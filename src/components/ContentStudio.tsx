"use client";

import {
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ClipboardCheck,
  CloudUpload,
  Download,
  ExternalLink,
  FileText,
  Gauge,
  Hash,
  History,
  Layers3,
  LayoutDashboard,
  Link2,
  Linkedin,
  Loader2,
  LogOut,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Settings2,
  ShieldCheck,
  Video,
  Sparkles,
  TriangleAlert,
  Wand2,
  X,
  Zap
} from "lucide-react";
import { ChangeEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LocaleContext, translate, UiLanguage, useTranslation } from "@/lib/i18n";
// Type-only: @/lib/auth pulls in mysql2 and next/headers, which must not reach the client bundle.
import type { User } from "@/lib/auth";
import JSZip from "jszip";
import fixedArticle from "@/data/test-article.json";
import { validateBrowserArticle } from "@/lib/browser-import";
import { normalizeAnalysis } from "@/lib/normalize-analysis";
import ProjectStorage from "@/components/ProjectStorage";
import MembersPanel from "@/components/MembersPanel";
import FeishuSettingsPanel from "@/components/FeishuSettingsPanel";
import ConnectAccountsDialog from "@/components/ConnectAccountsDialog";
import SocialAccountsView from "@/components/SocialAccountsView";
import OverviewView from "@/components/OverviewView";
import PostsView from "@/components/PostsView";
import PostEditorView from "@/components/PostEditorView";
import ThemeToggle from "@/components/ThemeToggle";
import LanguageMenu from "@/components/LanguageMenu";
import type { ProjectSnapshot } from "@/lib/project-schema";
import { getAssetStatusFields, getPersistedAssets, getPublishBadge, getSubmissionBindingKey, getSubmissionStatusQueries, mergeSubmissionStatus, shouldPollSubmission } from "@/lib/submission-status";
import { fetchAssetDraftTasks, mergeDraftTask } from "@/lib/draft-submission-client";
import { isDraftSubmissionTask, type DraftSubmissionTask } from "@/lib/draft-submission-types";
import { getMatchingSocialAccounts, normalizeSocialPlatform } from "@/lib/social-account-platform";
import { createClientId } from "@/lib/client-id";
import type { EngineHealth, ReviewStatus, SubmissionStatusSnapshot } from "@/lib/types";
import { alignSourceConfig, ImportedSource } from "@/lib/source-config";
import SocialPreview from "@/components/SocialPreview";
import AssetImageEditor from "@/components/AssetImageEditor";
import { getImagePreviewUrl, imageSelectionError } from "@/lib/image-types";
import {
  ContentAsset,
  DEFAULT_PLATFORMS,
  FactItem,
  SocialAccount,
  MAX_REVISIONS,
  MAX_TURNS,
  PLATFORM_META,
  Platform,
  ProjectConfig,
  RewriteCandidate,
  RewriteMessage,
  RewriteRecord,
  RewriteSnapshot,
  SourceAnalysis
} from "@/lib/types";

type View = "overview" | "posts" | "workspace" | "facts" | "assets" | "export" | "accounts" | "settings";

/** Views that belong to the AI project shell. Background generation may only move the user between these. */
const AI_VIEWS: View[] = ["workspace", "facts", "assets"];
const ALL_VIEWS: View[] = ["overview", "posts", "workspace", "facts", "assets", "export", "accounts", "settings"];
type PostsStatusFilter = "all" | "draft" | "pushing" | "pushed" | "attention";

/** "Alex Lee" -> "AL", a single CJK name -> its first character. */
const initials = (name: string) => name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase() || "?";

const navItems: { id: View; label: string; icon: typeof LayoutDashboard }[] = [
  { id: "overview", label: "Overview", icon: Gauge },
  { id: "posts", label: "Posts", icon: Send },
  { id: "workspace", label: "Workspace", icon: LayoutDashboard },
  { id: "facts", label: "Source references", icon: ClipboardCheck },
  { id: "assets", label: "Content assets", icon: Layers3 },
  { id: "export", label: "Export center", icon: Download },
  { id: "accounts", label: "Social accounts", icon: Link2 }
];

const platformGroups: { label: string; platforms: Platform[] }[] = [
  { label: "Social channels", platforms: DEFAULT_PLATFORMS }
];

/**
 * Channels are independent, so each one is its own request in a small pool and lands in the grid
 * the moment it arrives. The pool is one wave for a full five-channel pack, and stays moderate
 * rather than unbounded: a provider that rate-limits bursts drops channels to network errors.
 */
const PACK_CONCURRENCY = 5;

const initialConfig: ProjectConfig = {
  name: "",
  title: "",
  category: "",
  language: "en",
  audience: "",
  cta: "",
  websiteUrl: "",
  sourceUrl: "",
  tone: "Clear and professional",
  publishDate: "",
  imageUrl: ""
};

function platformIcon(platform: Platform) {
  const meta = PLATFORM_META[platform];
  if (platform === "facebook") return <span className="brand-letter facebook-letter">f</span>;
  if (platform === "linkedin") return <Linkedin size={16} strokeWidth={2.5} />;
  return <span className="platform-glyph">{meta.icon}</span>;
}

function labelForAsset(asset: ContentAsset, t: (text: string) => string) {
  const assetType = t((asset.assetType || "content asset").replaceAll("_", " "));
  if (asset.platform === "instagram" && asset.assetType === "carousel" && Array.isArray(asset.meta?.slides) && asset.meta.slides.length > 0) {
    return `${assetType} · ${asset.meta.slides.length} ${t("slides")}`;
  }
  return assetType;
}

/**
 * Gateways and proxies answer with HTML error pages, and so does a 404 for a route a stale tab
 * still calls. Parsing that as JSON yields "Unexpected token '<'", which names neither the cause
 * nor the status, so the status and the likely fix are surfaced instead.
 */
async function readJson<T>(response: Response): Promise<T> {
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`Unexpected HTTP ${response.status} from the server (HTML instead of JSON). Usually a gateway error page or a stale page calling a route that no longer exists — hard-refresh (Cmd+Shift+R), then retry.`);
  }
}

/** One row of the publish audit as returned by GET /api/social/publishes. */
interface PublishHistoryEntry {
  id: string;
  assetId: string;
  accountName: string;
  publishedByName: string;
  postizPostId: string | null;
  publishedUrl: string | null;
  scheduledAt: string | null;
  status: "drafted" | "published" | "queued" | "failed";
  reviewStatus?: ReviewStatus;
  rejectedDetectedAt?: string | null;
  error: string | null;
  createdAt: string;
}

function PublishBadge({ asset }: { asset: Pick<ContentAsset, "publishStatus" | "reviewStatus" | "rejectedDetectedAt" | "publishedUrl"> }) {
  const t = useTranslation();
  const badge = getPublishBadge(asset);
  const detected = badge.className === "rejected" && asset.rejectedDetectedAt;
  return <span className={`publish-pill ${badge.className}`} title={detected ? `${t("First detected")}: ${new Date(detected).toLocaleString()}` : undefined}>
    {badge.className === "published" ? "✓ " : ""}{t(badge.label)}
    {badge.className === "published" && asset.publishedUrl && <a href={asset.publishedUrl} target="_blank" rel="noreferrer" title={t("View post")} onClick={event => event.stopPropagation()}><ExternalLink size={10} /></a>}
  </span>;
}

export default function ContentStudio({ user, claimedProjects }: { user: User; claimedProjects: number }) {
  const [uiLanguage, setUiLanguage] = useState<UiLanguage>("en");
  // Set by the sign-in redirect when this browser's pre-account projects were adopted into the account.
  const announcedClaim = useRef(false);
  useEffect(() => {
    if (claimedProjects > 0 && !announcedClaim.current) {
      announcedClaim.current = true;
      notify(translate(uiLanguage, "Projects saved in this browser before sign-in are now in your account."));
    }
  }, [claimedProjects, uiLanguage]);
  useEffect(() => {
    try {
      const saved = localStorage.getItem("polaris-ui-language");
      if (saved === "zh" || saved === "vi" || saved === "th" || saved === "en") setUiLanguage(saved);
      else if (navigator.language.startsWith("zh")) setUiLanguage("zh");
      else if (navigator.language.startsWith("vi")) setUiLanguage("vi");
      else if (navigator.language.startsWith("th")) setUiLanguage("th");
    } catch { /* Storage may be unavailable in private browsing. */ }
  }, []);
  useEffect(() => { document.documentElement.lang = uiLanguage === "zh" ? "zh-CN" : uiLanguage === "th" ? "th-TH" : uiLanguage; }, [uiLanguage]);
  function changeUiLanguage(value: UiLanguage) {
    setUiLanguage(value);
    try { localStorage.setItem("polaris-ui-language", value); } catch { /* Optional preference. */ }
  }
  const t = (text: string) => translate(uiLanguage, text);
  const [view, setView] = useState<View>("overview");
  // Manual-post routing: the list, the composer and an existing post all live under view "posts".
  const [activePostId, setActivePostId] = useState("");
  const [postsComposing, setPostsComposing] = useState(false);
  const [postsInitialStatus, setPostsInitialStatus] = useState<PostsStatusFilter>("all");
  // Bumped whenever the editor saves, so the list refetches when the user goes back to it.
  const [postsRefreshToken, setPostsRefreshToken] = useState(0);
  const [postEditorSession, setPostEditorSession] = useState(0);
  const [postDeletionPending, setPostDeletionPending] = useState(false);
  const postDeletionLocation = useRef("");
  const handlePostDeletionPending = useCallback((pending: boolean) => {
    postDeletionLocation.current = pending ? window.location.href : "";
    setPostDeletionPending(pending);
  }, []);
  const viewRef = useRef<View>("overview");
  viewRef.current = view;
  const [config, setConfig] = useState<ProjectConfig>(() => alignSourceConfig(initialConfig, fixedArticle, new Set()));
  const editedConfig = useRef(new Set<keyof ProjectConfig>());
  const importedSource = useRef<ImportedSource | null>(fixedArticle);
  const [sourceText, setSourceText] = useState(fixedArticle.text);
  const [sourceName, setSourceName] = useState("wikifx-202609079764964517.snapshot.json");
  const [sourcePending, setSourcePending] = useState(false);
  const [sourceError, setSourceError] = useState("");
  const [browserArticle, setBrowserArticle] = useState<ImportedSource | null>(null);
  const [analysis, setAnalysis] = useState<SourceAnalysis | null>(null);
  const [assets, setAssets] = useState<ContentAsset[]>([]);
  const [selectedPlatforms, setSelectedPlatforms] = useState<Platform[]>(DEFAULT_PLATFORMS);
  const [selectedAsset, setSelectedAsset] = useState<ContentAsset | null>(null);
  const [imageUploading, setImageUploading] = useState(false);
  const imageUploadingRef = useRef(false);
  const assetUploadLocation = useRef("");
  const [assetEditorSession, setAssetEditorSession] = useState(0);
  const handleAssetMediaBusy = useCallback((busy: boolean) => {
    imageUploadingRef.current = busy;
    assetUploadLocation.current = busy ? window.location.href : "";
    setImageUploading(busy);
  }, []);
  const [deliveryDraft, setDeliveryDraft] = useState("{}");
  const [assetFilter, setAssetFilter] = useState<Platform | "all">("all");
  const [loading, setLoading] = useState<"parse" | "fetch" | "analyze" | "generate" | "export" | null>(null);
  const [toast, setToast] = useState("");
  const [submissionNotice, setSubmissionNotice] = useState("");
  const [usedFallback, setUsedFallback] = useState(false);
  const [generationRun, setGenerationRun] = useState("");
  const [pendingPlatforms, setPendingPlatforms] = useState<Platform[]>([]);
  const [instruction, setInstruction] = useState("");
  const [optionCount, setOptionCount] = useState(2);
  const [candidates, setCandidates] = useState<RewriteCandidate[]>([]);
  const [pendingInstruction, setPendingInstruction] = useState("");
  const [droppedTurns, setDroppedTurns] = useState(0);
  const [rewriting, setRewriting] = useState(false);
  const [rewriteError, setRewriteError] = useState("");
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);
  const [socialAccounts, setSocialAccounts] = useState<SocialAccount[]>([]);
  const [engines, setEngines] = useState<EngineHealth[]>([]);
  const [postizConfigured, setPostizConfigured] = useState<boolean>(false);
  const [postizUiUrl, setPostizUiUrl] = useState<string>("");
  const [postizOAuthConfigured, setPostizOAuthConfigured] = useState(false);
  const [channelsLoading, setChannelsLoading] = useState(true);
  const [channelsSyncedAt, setChannelsSyncedAt] = useState("");
  const [connectionNotice, setConnectionNotice] = useState("");
  const channelRequestSequence = useRef(0);
  const [connectOpen, setConnectOpen] = useState(false);
  // Distinguishes "all publishing engines are unreachable" from "one engine degraded" or "no accounts yet".
  const [channelsError, setChannelsError] = useState("");
  const [channelsPartialError, setChannelsPartialError] = useState("");
  const [drawerMode, setDrawerMode] = useState<"edit" | "preview">("edit");
  const [publishModalAsset, setPublishModalAsset] = useState<ContentAsset | null>(null);
  const [publishHistory, setPublishHistory] = useState<PublishHistoryEntry[]>([]);
  // Set by ProjectStorage once the current project has a saved id; rides along on publish calls
  // so the audit can tie each post back to its content project.
  const [currentProjectId, setCurrentProjectId] = useState<string>("");
  const currentProjectRef = useRef("");
  const assetsRef = useRef(assets);
  assetsRef.current = assets;
  const submissionAttempts = useRef(new Map<string, number>());
  const acceptanceFlights = useRef(new Set<string>());
  const [acceptingAssetIds, setAcceptingAssetIds] = useState<string[]>([]);
  const changeCurrentProject = useCallback((projectId: string) => {
    currentProjectRef.current = projectId;
    setCurrentProjectId(projectId);
  }, []);
  const [selectedAccountId, setSelectedAccountId] = useState<string>("");
  const matchingAccounts = getMatchingSocialAccounts(socialAccounts, publishModalAsset?.platform);
  const preferredAccountId = selectedAccountId || publishModalAsset?.targetAccountId;
  const effectiveSelectedAccountId = preferredAccountId
    ? matchingAccounts.find(account => account.id === preferredAccountId)?.id ?? ""
    : matchingAccounts[0]?.id ?? "";
  useEffect(() => {
    if (!publishModalAsset) setSelectedAccountId("");
    else if (effectiveSelectedAccountId) setSelectedAccountId(effectiveSelectedAccountId);
  }, [publishModalAsset, effectiveSelectedAccountId]);
  const publishing = Boolean(publishModalAsset && (acceptingAssetIds.includes(publishModalAsset.id)
    || publishModalAsset.publishStatus === "publishing" || publishModalAsset.publishStatus === "pending_unknown"));
  // Conversations are kept per asset so reopening the drawer continues where the editor left off.
  const [threads, setThreads] = useState<Record<string, RewriteMessage[]>>({});
  const threadOnOpen = useRef<RewriteMessage[]>([]);
  const columnsAnchor = useRef<HTMLDivElement | null>(null);
  const rewriteSequence = useRef(0);
  const packSequence = useRef(0);
  const historyRequestSequence = useRef(0);

  const loadChannels = useCallback(async () => {
    const requestSequence = ++channelRequestSequence.current;
    setChannelsLoading(true);
    try {
      const res = await fetch("/api/social/channels", { cache: "no-store" });
      const data = await readJson<{ configured?: boolean; oauthConfigured?: boolean; accounts?: SocialAccount[]; engines?: EngineHealth[]; uiUrl?: string | null; error?: string; partialError?: string }>(res);
      if (requestSequence !== channelRequestSequence.current) return;
      if (res.status === 401 || res.status === 403) {
        setSocialAccounts([]);
        setEngines([]);
        setPostizOAuthConfigured(false);
        setChannelsPartialError("");
        throw new Error(data.error || "Sign in to continue.");
      }
      if (!res.ok) throw new Error(data.error || "Could not reach the server.");
      setPostizConfigured(Boolean(data.configured));
      setPostizOAuthConfigured(Boolean(data.oauthConfigured));
      setPostizUiUrl(data.uiUrl || "");
      setEngines(Array.isArray(data.engines) ? data.engines : []);
      setChannelsPartialError(typeof data.partialError === "string" ? data.partialError : "");
      if (data.error) throw new Error(data.error);
      setChannelsError("");
      const accounts = Array.isArray(data.accounts) ? data.accounts : null;
      if (accounts) {
        setSocialAccounts(accounts);
        setChannelsSyncedAt(new Date().toISOString());
      }
    } catch (error) {
      if (requestSequence === channelRequestSequence.current) setChannelsError(error instanceof Error ? error.message : "Could not reach the server.");
    } finally {
      if (requestSequence === channelRequestSequence.current) setChannelsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadChannels();
  }, [loadChannels]);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    const requestedView = query.get("view");
    if (requestedView && ALL_VIEWS.includes(requestedView as View)) {
      setView(requestedView as View);
      if (requestedView === "posts") {
        const requestedPostId = query.get("postId");
        if (requestedPostId && /^[a-f0-9-]{36}$/i.test(requestedPostId)) setActivePostId(requestedPostId);
        else if (query.get("compose") === "new") setPostsComposing(true);
      }
    }
    const outcome = query.get("connection");
    if (outcome !== "returned" && outcome !== "invalid") return;
    setConnectionNotice(outcome === "returned"
      ? "Authorisation completed. Your social account is connected to your Polaris user."
      : "The authorisation return expired or belongs to another session. Please start again.");
    query.delete("connection");
    window.history.replaceState(null, "", `${window.location.pathname}?${query.toString()}`);
    if (window.opener) {
      window.opener.postMessage({ type: "POLARIS_POSTIZ_RETURNED", outcome }, window.location.origin);
      window.close();
    }
  }, []);

  /**
   * Address-bar sync. Every view change — whether it came from the sidebar, a card or the storage
   * bar — is reflected in the URL so refresh, sharing and back/forward keep working. The first run
   * replaces the entry instead of pushing, so loading "/" does not add a duplicate history step.
   */
  const firstRouteSync = useRef(true);
  useEffect(() => {
    const url = view === "posts"
      ? postsComposing ? "/?view=posts&compose=new"
        : activePostId ? `/?view=posts&postId=${activePostId}`
          : "/?view=posts"
      : `/?view=${view}`;
    const current = `${window.location.pathname}${window.location.search}`;
    if (current === url) { firstRouteSync.current = false; return; }
    const state = { polarisView: view };
    if (firstRouteSync.current) {
      firstRouteSync.current = false;
      window.history.replaceState(state, "", url);
    } else {
      window.history.pushState(state, "", url);
    }
  }, [view, activePostId, postsComposing]);

  useEffect(() => {
    function onPopState() {
      if (postDeletionLocation.current || assetUploadLocation.current) {
        window.history.pushState(null, "", postDeletionLocation.current || assetUploadLocation.current);
        return;
      }
      const query = new URLSearchParams(window.location.search);
      const requestedView = query.get("view");
      const nextView = requestedView && ALL_VIEWS.includes(requestedView as View) ? requestedView as View : "overview";
      setPostEditorSession(session => session + 1);
      if (nextView === "posts") {
        const requestedPostId = query.get("postId");
        setActivePostId(requestedPostId && /^[a-f0-9-]{36}$/i.test(requestedPostId) ? requestedPostId : "");
        setPostsComposing(query.get("compose") === "new" && !requestedPostId);
      } else {
        setActivePostId("");
        setPostsComposing(false);
      }
      setView(nextView);
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    const preventUploadLoss = (event: BeforeUnloadEvent) => {
      if (!imageUploadingRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", preventUploadLoss);
    return () => window.removeEventListener("beforeunload", preventUploadLoss);
  }, []);

  useEffect(() => {
    if (view !== "accounts") return;
    function refreshOnReturn() { void loadChannels(); }
    window.addEventListener("focus", refreshOnReturn);
    return () => window.removeEventListener("focus", refreshOnReturn);
  }, [view, loadChannels]);

  // Channels are connected in Postiz, outside this app; refresh when the publish dialog opens so a
  // channel added moments ago shows up without a full page reload.
  useEffect(() => {
    if (publishModalAsset) void loadChannels();
  }, [publishModalAsset, loadChannels]);

  const loadPublishHistory = useCallback(async (assetId: string) => {
    const requestSequence = ++historyRequestSequence.current;
    const projectId = currentProjectRef.current;
    const projectEpoch = packSequence.current;
    setPublishHistory([]);
    try {
      const parameters = new URLSearchParams({ assetId });
      if (projectId) parameters.set("projectId", projectId);
      const res = await fetch(`/api/social/publishes?${parameters}`);
      if (!res.ok) return;
      const data = await readJson<{ publishes?: PublishHistoryEntry[] }>(res);
      if (requestSequence === historyRequestSequence.current && projectId === currentProjectRef.current
        && projectEpoch === packSequence.current && Array.isArray(data.publishes)) setPublishHistory(data.publishes);
    } catch { /* History is informational; the publish flow does not depend on it. */ }
  }, []);

  useEffect(() => {
    if (publishModalAsset) void loadPublishHistory(publishModalAsset.id);
  }, [publishModalAsset, loadPublishHistory]);

  // Poll local, owner-filtered facts for exact submissions, never Postiz or a global history page.
  const submissionPollKey = JSON.stringify(assets.filter(shouldPollSubmission).map(asset => [asset.id, getSubmissionBindingKey(asset), asset.targetAccountId]));
  const contentEpoch = packSequence.current;
  const draftTaskPollKey = assets.map(asset => asset.id).join(",");
  useEffect(() => {
    if (!draftTaskPollKey) return;
    const controller = new AbortController();
    const projectEpoch = packSequence.current;
    let inFlight = false;
    const isCurrent = () => !controller.signal.aborted && currentProjectRef.current === currentProjectId && packSequence.current === projectEpoch;
    const refreshTasks = async () => {
      if (inFlight || document.hidden || !isCurrent()) return;
      inFlight = true;
      const attempts = new Map(submissionAttempts.current);
      try {
        const tasks = await fetchAssetDraftTasks(draftTaskPollKey.split(","), currentProjectId, controller.signal);
        if (!isCurrent()) return;
        const merge = (asset: ContentAsset) => {
          if (attempts.get(asset.id) !== submissionAttempts.current.get(asset.id) || acceptanceFlights.current.has(asset.id)) return asset;
          const task = tasks.find(candidate => candidate.sourceId === asset.id
            && (!asset.targetAccountId || candidate.integrationId === asset.targetAccountId));
          return task ? mergeDraftTask(asset, task) : asset;
        };
        setAssets(current => {
          const merged = current.map(merge);
          return merged.some((asset, index) => asset !== current[index]) ? merged : current;
        });
        setSelectedAsset(current => current ? merge(current) : current);
        setPublishModalAsset(current => current ? merge(current) : current);
      } catch { /* Durable work remains pending until local status can be read again. */ }
      finally { inFlight = false; }
    };
    void refreshTasks();
    const timer = window.setInterval(refreshTasks, 5_000);
    window.addEventListener("focus", refreshTasks);
    return () => { controller.abort(); window.clearInterval(timer); window.removeEventListener("focus", refreshTasks); };
  }, [draftTaskPollKey, currentProjectId, contentEpoch]);
  useEffect(() => {
    if (!assetsRef.current.some(shouldPollSubmission)) return;
    const controller = new AbortController();
    const projectId = currentProjectId;
    const projectEpoch = packSequence.current;
    let inFlight = false;
    const isCurrentProject = () => !controller.signal.aborted && currentProjectRef.current === projectId && packSequence.current === projectEpoch;
    async function syncSubmissionStatus() {
      if (inFlight || !isCurrentProject()) return;
      const requestedAssets = assetsRef.current.filter(shouldPollSubmission);
      const attempts = new Map(requestedAssets.map(asset => [asset.id, submissionAttempts.current.get(asset.id)]));
      const queries = getSubmissionStatusQueries(requestedAssets, projectId);
      if (!queries.length) return;
      inFlight = true;
      try {
        const snapshots: SubmissionStatusSnapshot[] = [];
        for (const parameters of queries) {
          if (!isCurrentProject()) return;
          const res = await fetch(`/api/social/submission-status?${parameters}`, { signal: controller.signal, cache: "no-store" });
          if (!res.ok) return;
          const data = await readJson<{ submissions?: SubmissionStatusSnapshot[] }>(res);
          if (!isCurrentProject() || !Array.isArray(data.submissions)) return;
          snapshots.push(...data.submissions);
        }
        const mergeCurrent = (asset: ContentAsset) => {
          const requested = requestedAssets.find(entry => entry.id === asset.id);
          if (!isCurrentProject() || !requested || attempts.get(asset.id) !== submissionAttempts.current.get(asset.id)) return asset;
          return mergeSubmissionStatus(asset, requested, snapshots);
        };
        setAssets(current => {
          const merged = current.map(mergeCurrent);
          return merged.some((asset, index) => asset !== current[index]) ? merged : current;
        });
        setSelectedAsset(current => current ? mergeCurrent(current) : current);
        setPublishModalAsset(current => current ? mergeCurrent(current) : current);
      } catch { /* Keep the last known facts; the next interval retries local tracking. */ }
      finally { inFlight = false; }
    }
    void syncSubmissionStatus();
    const interval = setInterval(syncSubmissionStatus, 30000);
    return () => { controller.abort(); clearInterval(interval); };
  }, [submissionPollKey, currentProjectId, contentEpoch]);

  useEffect(() => {
    document.documentElement.dataset.polarisArticleImport = "v1";
    function receiveArticle(event: MessageEvent) {
      if (event.source !== window || event.origin !== window.location.origin || event.data?.type !== "POLARIS_BROWSER_ARTICLE" || event.data.version !== 1) return;
      const requestId = event.data.requestId;
      if (typeof requestId !== "string" || requestId.length > 100) return;
      const article = validateBrowserArticle(event.data.article);
      const accepted = Boolean(article && !browserArticle && loading === null && !selectedAsset);
      if (accepted) setBrowserArticle(article);
      window.postMessage({ type: "POLARIS_ARTICLE_ACK", requestId, ok: accepted }, window.location.origin);
    }
    window.addEventListener("message", receiveArticle);
    return () => {
      delete document.documentElement.dataset.polarisArticleImport;
      window.removeEventListener("message", receiveArticle);
    };
  }, [browserArticle, loading, selectedAsset]);

  const activeThread = selectedAsset ? threads[selectedAsset.id] || [] : [];
  const presets = [
    ...(selectedAsset?.riskFlags.length ? ["Fix the flagged issues"] : []),
    "Try a different opening",
    "Make it more conversational",
    "Focus on one angle",
    "Strengthen the CTA",
    "Shorten it",
    "Keep every number and date"
  ];

  // A candidate is previewed by projecting it into the draft column, so the text under review is
  // read in the real editor instead of a nested scroll box.
  const previewCandidate = previewIndex !== null ? candidates[previewIndex] || null : null;
  const viewAsset = previewCandidate && selectedAsset ? {
    ...previewCandidate.asset, imageUrl: selectedAsset.imageUrl, imageMediaIds: selectedAsset.imageMediaIds, videoMediaId: selectedAsset.videoMediaId
  } : selectedAsset;
  const viewRiskFlags = previewCandidate ? [...new Set([...previewCandidate.asset.riskFlags, ...previewCandidate.issues])] : selectedAsset?.riskFlags ?? [];

  const filteredAssets = useMemo(() => {
    const list = assetFilter === "all" ? assets : assets.filter((asset) => asset.platform === assetFilter);
    // Channels arrive out of order, so sort back into the canonical channel order to stop the grid
    // reshuffling while a pack is still filling in.
    return [...list].sort((a, b) => DEFAULT_PLATFORMS.indexOf(a.platform) - DEFAULT_PLATFORMS.indexOf(b.platform) || a.id.localeCompare(b.id));
  }, [assetFilter, assets]);

  /**
   * `source` tells apart the silent restore on page load from the user asking for a project:
   * an automatic restore must never drag someone away from Overview or Posts, where they are
   * working on something unrelated to the AI project that happens to load in the background.
   */
  function restoreProject(snapshot: ProjectSnapshot, source: "auto" | "manual" = "manual") {
    if (imageUploadingRef.current) return;
    clearDerivedContent();
    importedSource.current = snapshot.importedSource;
    editedConfig.current = new Set(snapshot.editedConfig);
    setConfig(snapshot.config); setSourceText(snapshot.sourceText); setSourceName(snapshot.sourceName);
    setSourcePending(snapshot.sourcePending); setSourceError(""); setBrowserArticle(null);
    setAnalysis(snapshot.analysis); setAssets(snapshot.assets); setSelectedPlatforms(snapshot.selectedPlatforms);
    setThreads(snapshot.threads); setUsedFallback(snapshot.usedFallback); setGenerationRun(snapshot.generationRun);
    const staysOnManualPosts = viewRef.current === "overview" || viewRef.current === "posts";
    if (source === "manual" || !staysOnManualPosts) setView(snapshot.assets.length ? "assets" : "workspace");
  }

  function notify(message: string) {
    setToast(message);
    window.setTimeout(() => setToast(""), 3200);
  }

  function signOut() {
    if (imageUploadingRef.current || postDeletionLocation.current) return;
    // Navigate regardless of the response: the cookie is cleared client-side either way.
    void fetch("/api/auth/logout", { method: "POST" }).finally(() => location.assign("/login"));
  }

  function updateConfig(field: keyof ProjectConfig, value: string) {
    if (field === "sourceUrl") {
      setSourcePending(value.trim() !== (importedSource.current?.sourceUrl || ""));
      setSourceError("");
      clearDerivedContent();
    }
    editedConfig.current.add(field);
    setConfig((current) => {
      const next = { ...current, [field]: value };
      return (field === "language" || field === "category") && importedSource.current
        ? alignSourceConfig(next, importedSource.current, editedConfig.current)
        : next;
    });
  }

  function clearDerivedContent() {
    packSequence.current += 1;
    rewriteSequence.current += 1;
    setRewriting(false);
    setThreads({});
    clearCandidates();
    setAnalysis(null);
    setAssets([]);
    setPendingPlatforms([]);
    setSelectedAsset(null);
    setPublishModalAsset(null);
    historyRequestSequence.current += 1;
    setPublishHistory([]);
    setAcceptingAssetIds([]);
    setAssetFilter("all");
    setUsedFallback(false);
    setLoading(null);
  }

  function importSource(source: ImportedSource, filename: string) {
    importedSource.current = source;
    setSourcePending(false);
    setSourceError("");
    setSourceText(source.text);
    setSourceName(filename);
    setConfig((current) => alignSourceConfig(current, source, editedConfig.current));
    clearDerivedContent();
  }

  function editSourceText(text: string) {
    const source = { ...importedSource.current, text };
    importedSource.current = source;
    setSourcePending(false);
    setSourceError("");
    setSourceText(text);
    setSourceName("");
    setConfig((current) => alignSourceConfig(current, source, editedConfig.current));
    clearDerivedContent();
  }

  function downloadSource() {
    const source = importedSource.current;
    if (!source?.text) return;
    const payload = { ...source, characterCount: source.text.length, exportedAt: new Date().toISOString() };
    const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "polaris-article.json";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setLoading("parse");
    try {
      const form = new FormData();
      form.append("file", file);
      const response = await fetch("/api/parse", { method: "POST", body: form });
      const data = await readJson<ImportedSource & { error?: string }>(response);
      if (!response.ok) throw new Error(data.error || "Unable to parse file");
      importSource(data, file.name);
      notify("Article imported. Review the source before generating.");
    } catch (error) {
      notify(error instanceof Error ? error.message : t("Unable to import document"));
    } finally {
      setLoading(null);
    }
  }

  async function fetchArticle() {
    if (!config.sourceUrl.trim()) {
      notify("Add an article URL first.");
      return;
    }
    setLoading("fetch");
    setSourcePending(true);
    setSourceError("");
    try {
      const response = await fetch("/api/fetch-article", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: config.sourceUrl }) });
      const data = await readJson<ImportedSource & { error?: string; code?: string; characterCount?: number }>(response);
      if (!response.ok) throw new Error(data.code === "SOURCE_ACCESS_DENIED" ? "The website denied server access. Paste the article or import JSON exported from your local tool. The previous article is still displayed." : data.error || "Unable to fetch article");
      importSource({ ...data, sourceUrl: data.sourceUrl || config.sourceUrl }, data.title ? `${data.title}.url` : config.sourceUrl);
      notify(`${(data.characterCount || data.text?.length || 0).toLocaleString()} ${t("characters imported")}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unable to fetch article";
      setSourceError(message);
      notify(t(message));
    } finally {
      setLoading(null);
    }
  }

  async function analyzeArticle() {
    if (sourcePending) { notify(t("The new URL has not been imported. Fetch successfully, paste new text, or upload an article file first.")); return; }
    if (!sourceText.trim()) {
      notify("Add an article first. You can paste text or import a DOCX.");
      return;
    }
    if (loading) return;
    if (!selectedPlatforms.length) { notify(t("Select at least one channel first.")); return; }
    const run = ++packSequence.current;
    setLoading("analyze");
    try {
      const response = await fetch("/api/analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ article: sourceText, title: config.title })
      });
      const data = await readJson<Record<string, unknown> & { error?: string }>(response);
      if (run !== packSequence.current) return;
      if (!response.ok) throw new Error(data.error || "Analysis failed");
      const mapped = normalizeAnalysis(data, sourceText, config.title);
      // The team has reviewed the article. This is source authorization, not an
      // assertion that the model's individual extractions were manually reviewed.
      // Unmatched excerpts remain excluded by normalizeAnalysis.
      const authorized: SourceAnalysis = { ...mapped, sourceReviewBasis: "team-reviewed-article", facts: mapped.facts.map(fact => ({ ...fact, verified: fact.usableOnSocial })) };
      if (!authorized.facts.some(fact => fact.verified)) throw new Error(t("No source-backed facts were extracted. Please retry; your article is preserved."));
      setAnalysis(authorized);
      await generatePack(config, authorized, selectedPlatforms, "Content pack generated and ready for review.");
    } catch (error) {
      if (run === packSequence.current) notify(error instanceof Error ? error.message : t("Analysis failed"));
    } finally {
      if (run === packSequence.current) setLoading(null);
    }
  }

  function updateFact(id: string, patch: Partial<FactItem>) {
    setAnalysis((current) => current ? { ...current, facts: current.facts.map((fact) => fact.id === id ? { ...fact, ...patch } : fact) } : current);
  }

  /**
   * Channels are independent, so each one is its own request in a small pool. The grid opens
   * straight away and fills in as results land, so the first drafts are readable in seconds instead
   * of after the slowest channel has finished.
   */
  async function generatePack(configToUse: ProjectConfig, analysisToUse: SourceAnalysis, platforms: Platform[], doneMessage: string) {
    if (!platforms.length) {
      notify("Select at least one channel first.");
      return;
    }
    const run = ++packSequence.current;
    rewriteSequence.current += 1;
    setSelectedAsset(null);
    setPublishModalAsset(null);
    setAcceptingAssetIds([]);
    setRewriting(false);
    setThreads({});
    clearCandidates();
    setLoading("generate");
    const generationId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    setGenerationRun(generationId);
    setAssets([]);
    setUsedFallback(false);
    setPendingPlatforms(platforms);
    // The pack fills in as it arrives, but it must not steal the navigation if the user has moved
    // on to Overview or Posts while the analysis was running.
    if (AI_VIEWS.includes(viewRef.current)) setView("assets");
    const queue = [...platforms];
    let failed = 0;
    async function worker() {
      // `let` in a for-head gives every iteration its own binding. A while-loop variable would be
      // read back after the loop had already moved on, because React runs the updater below long
      // after this turn finished — which left the first wave stuck as "generating" forever.
      for (let channel = queue.shift(); channel; channel = queue.shift()) {
        if (run !== packSequence.current) return;
        try {
          const response = await fetch("/api/generate", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ config: configToUse, analysis: analysisToUse, platforms: [channel] })
          });
          const data = await readJson<{ error?: string; assets?: ContentAsset[]; usedFallback?: boolean }>(response);
          if (!response.ok) throw new Error(data.error || "Generation failed");
          if (run !== packSequence.current) return;
          // Provider IDs repeat across runs; a durable result must never attach to a newer pack.
          setAssets((current) => [...current, ...(data.assets || []).map(asset => ({ ...asset, id: `${asset.id.slice(0, 36)}-${generationId}` }))]);
          setUsedFallback((current) => current || Boolean(data.usedFallback));
        } catch {
          failed += 1;
        } finally {
          if (run === packSequence.current) setPendingPlatforms((current) => current.filter((item) => item !== channel));
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PACK_CONCURRENCY, queue.length) }, worker));
    if (run !== packSequence.current) return;
    setLoading(null);
    notify(failed ? `${failed} ${t("channels could not be generated.")}` : doneMessage);
  }

  function generateContent(analysisToUse: SourceAnalysis = analysis as SourceAnalysis) {
    if (sourcePending) { notify(t("The new URL has not been imported. Fetch successfully, paste new text, or upload an article file first.")); return; }
    if (!analysisToUse) return;
    return generatePack(config, analysisToUse, selectedPlatforms, "Content pack generated and ready for review.");
  }

  async function approveFactsAndGenerate() {
    if (!analysis) return;
    if (!analysis.facts.some(fact => fact.verified && fact.usableOnSocial)) {
      notify(t("Select and confirm at least one usable fact first."));
      return;
    }
    await generateContent(analysis);
  }

  function clearCandidates() {
    setCandidates([]);
    setPreviewIndex(null);
    setRewriteError("");
  }

  /** Discarding is a decision too: the rejected summaries become context the next request sees. */
  function discardCandidates() {
    if (selectedAsset && candidates.length) {
      const rejected = candidates.map((candidate, index) => `Option ${index + 1}: ${candidate.changeSummary}`).join(" | ");
      setThreads((current) => ({
        ...current,
        [selectedAsset.id]: [
          ...(current[selectedAsset.id] || []),
          { role: "assistant" as const, text: `(not applied) ${rejected}`, at: new Date().toISOString(), adopted: false }
        ].slice(-MAX_TURNS)
      }));
    }
    clearCandidates();
  }

  function openAsset(asset: ContentAsset, mode: "edit" | "preview" = "edit") {
    if (imageUploadingRef.current) return;
    setAssetEditorSession(session => session + 1);
    setDrawerMode(mode);
    rewriteSequence.current += 1;
    setRewriting(false);
    setSelectedAsset(asset);
    setDeliveryDraft(JSON.stringify(asset.meta || {}, null, 2));
    setInstruction("");
    clearCandidates();
    setDroppedTurns(0);
    setPendingInstruction("");
    threadOnOpen.current = threads[asset.id] ? [...threads[asset.id]] : [];
  }

  // Closing without saving rolls the conversation back too: the thread must never claim a change
  // the draft did not keep.
  const closeDrawer = useCallback(() => {
    if (imageUploadingRef.current) return;
    rewriteSequence.current += 1;
    setRewriting(false);
    const id = selectedAsset?.id;
    setSelectedAsset(null);
    clearCandidates();
    setInstruction("");
    if (!id) return;
    setThreads((current) => {
      const next = { ...current };
      if (threadOnOpen.current.length) next[id] = threadOnOpen.current;
      else delete next[id];
      return next;
    });
  }, [selectedAsset]);

  useEffect(() => {
    if (!selectedAsset) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") closeDrawer();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedAsset, closeDrawer]);

  // The answer lands in the draft column, so bring the columns into view rather than the option
  // cards at the bottom of a possibly long thread.
  useEffect(() => {
    if (candidates.length) columnsAnchor.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [candidates]);

  async function requestRewrite() {
    if (!selectedAsset || !analysis || imageUploadingRef.current) return;
    const text = instruction.trim();
    if (!text) { notify("Type what you want changed."); return; }
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(deliveryDraft);
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error("Invalid notes");
    } catch { notify(t("Delivery notes must be a valid JSON object.")); return; }
    const draft = { ...selectedAsset, meta };
    setSelectedAsset(draft);
    const run = ++rewriteSequence.current;
    setRewriting(true);
    // Options left over from the previous round were never adopted, so they become negative
    // context for this request: the model sees which directions were already tried and rejected.
    const rejected = candidates.map((candidate, index) => `Option ${index + 1}: ${candidate.changeSummary}`).join(" | ");
    const baseThread: RewriteMessage[] = rejected
      ? [...activeThread, { role: "assistant" as const, text: `(not applied) ${rejected}`, at: new Date().toISOString(), adopted: false }].slice(-MAX_TURNS)
      : activeThread;
    if (rejected) setThreads((current) => ({ ...current, [selectedAsset.id]: baseThread }));
    setRewriteError("");
    setCandidates([]);
    setPreviewIndex(null);
    try {
      const response = await fetch("/api/rewrite", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ config, analysis, asset: draft, turns: baseThread, instruction: text, count: optionCount })
      });
      const data = await readJson<{ error?: string; candidates?: RewriteCandidate[]; droppedTurns?: number }>(response);
      if (!response.ok) throw new Error(data.error || "Rewrite failed");
      if (run !== rewriteSequence.current) return;
      // The instruction joins the thread as soon as the model answers it, so the next request
      // inherits this round even when none of its options gets adopted.
      setThreads((current) => ({
        ...current,
        [selectedAsset.id]: [...(current[selectedAsset.id] || []), { role: "user" as const, text, at: new Date().toISOString() }].slice(-MAX_TURNS)
      }));
      setCandidates(data.candidates || []);
      // Open on the first option so the revision is visible in the draft column right away.
      setPreviewIndex(data.candidates?.length ? 0 : null);
      setDroppedTurns(Number(data.droppedTurns) || 0);
      setPendingInstruction(text);
    } catch (error) {
      if (run !== rewriteSequence.current) return;
      // Surface the failure in the panel, not only in a toast that can be missed.
      const message = error instanceof Error ? error.message : t("Rewrite failed");
      setRewriteError(message);
      notify(message);
    } finally {
      if (run === rewriteSequence.current) setRewriting(false);
    }
  }

  function adoptCandidate(candidate: RewriteCandidate) {
    if (!selectedAsset) return;
    const at = new Date().toISOString();
    const record: RewriteRecord = {
      at,
      instruction: pendingInstruction || candidate.changeSummary,
      before: { title: selectedAsset.title, content: selectedAsset.content, cta: selectedAsset.cta, meta: selectedAsset.meta, factIds: selectedAsset.factIds }
    };
    // Delivery notes merge rather than replace, so a revision that returns no meta keeps the brief.
    const meta = { ...selectedAsset.meta, ...candidate.asset.meta };
    setSelectedAsset({
      ...selectedAsset,
      title: candidate.asset.title,
      content: candidate.asset.content,
      cta: candidate.asset.cta,
      meta,
      factIds: candidate.asset.factIds,
      riskFlags: [...new Set([...candidate.asset.riskFlags, ...candidate.issues])],
      updatedAt: at,
      revisions: [...(selectedAsset.revisions || []), record].slice(-MAX_REVISIONS)
    });
    setDeliveryDraft(JSON.stringify(meta, null, 2));
    // The instruction turn was already recorded when the options came back; adopting only adds
    // the applied outcome so the thread shows what happened without duplicating the request.
    setThreads((current) => ({
      ...current,
      [selectedAsset.id]: [
        ...(current[selectedAsset.id] || []),
        { role: "assistant" as const, text: `(applied) ${candidate.changeSummary}`, at, adopted: true }
      ].slice(-MAX_TURNS)
    }));
    clearCandidates();
    notify("Option applied. Review it, then save the asset.");
  }

  function revertRevision(index: number) {
    if (!selectedAsset?.revisions) return;
    const snapshot: RewriteSnapshot = selectedAsset.revisions[index].before;
    const meta = snapshot.meta || {};
    setSelectedAsset({
      ...selectedAsset,
      title: snapshot.title,
      content: snapshot.content,
      cta: snapshot.cta,
      meta,
      factIds: snapshot.factIds,
      updatedAt: new Date().toISOString(),
      revisions: selectedAsset.revisions.slice(0, index)
    });
    setDeliveryDraft(JSON.stringify(meta, null, 2));
    notify("Reverted to the state before that revision.");
  }

  function saveAsset() {
    if (!selectedAsset || imageUploadingRef.current) return;
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(deliveryDraft);
      if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error("Invalid notes");
    } catch { notify(t("Delivery notes must be a valid JSON object.")); return; }
    rewriteSequence.current += 1;
    setRewriting(false);
    const draft = selectedAsset;
    // Merge the drawer's fields onto whatever the asset looks like now: a pack regenerated while
    // the editor was open must not be clobbered by a stale copy.
    setAssets((current) => current.map((asset) => asset.id === draft.id ? {
      ...asset,
      title: draft.title,
      content: draft.content,
      cta: draft.cta,
      deepLink: draft.deepLink,
      imageUrl: draft.imageUrl,
      imageMediaIds: draft.imageMediaIds,
      videoMediaId: draft.videoMediaId,
      ...getAssetStatusFields(asset),
      factIds: draft.factIds,
      riskFlags: draft.riskFlags,
      revisions: draft.revisions,
      meta,
      updatedAt: new Date().toISOString()
    } : asset));
    setSelectedAsset(null);
    clearCandidates();
    notify("Asset changes saved.");
  }

  /**
   * Hands the asset to Postiz as a draft. Polaris never publishes or schedules, so there is no
   * publish time to pass and no live URL to bring back; an administrator reviews and promotes the
   * draft inside Postiz.
   */
  async function submitDraft(asset: ContentAsset, accountId: string, announceResult = true) {
    if (imageUploadingRef.current) return { success: false, warning: false };
    if (acceptanceFlights.current.has(asset.id) || asset.publishStatus === "publishing" || asset.publishStatus === "pending_unknown") {
      return { success: false, warning: false };
    }
    if (channelsLoading || channelsError) {
      if (announceResult) notify(t(channelsLoading ? "Loading accounts..." : channelsError));
      return { success: false, warning: false };
    }
    const targetAccount = getMatchingSocialAccounts(socialAccounts, asset.platform).find(account => account.id === accountId);
    if (!targetAccount) {
      if (announceResult) notify(t("Select an available account for this platform."));
      return { success: false, warning: false };
    }
    const imageCount = asset.imageMediaIds === undefined ? Number(Boolean(!asset.videoMediaId && (asset.imageUrl ?? config.imageUrl))) : asset.imageMediaIds.length;
    const mediaError = imageSelectionError(asset.platform, imageCount, Boolean(asset.videoMediaId));
    if (mediaError) {
      if (announceResult) notify(t(mediaError));
      return { success: false, warning: false };
    }
    const projectId = currentProjectRef.current;
    if (!projectId) {
      if (announceResult) notify(t("Save the project before submitting a draft."));
      return { success: false, warning: false };
    }
    const projectEpoch = packSequence.current;
    const attempt = (submissionAttempts.current.get(asset.id) ?? 0) + 1;
    submissionAttempts.current.set(asset.id, attempt);
    const isCurrentAttempt = () => currentProjectRef.current === projectId && packSequence.current === projectEpoch && submissionAttempts.current.get(asset.id) === attempt;
    const updateAttempt = (update: (current: ContentAsset) => ContentAsset) => {
      const apply = (current: ContentAsset) => isCurrentAttempt() && current.id === asset.id ? update(current) : current;
      setAssets(current => current.map(apply));
      setSelectedAsset(current => current ? apply(current) : current);
      setPublishModalAsset(current => current ? apply(current) : current);
    };
    acceptanceFlights.current.add(asset.id);
    setAcceptingAssetIds(current => [...current, asset.id]);
    updateAttempt(current => ({ ...current, publishStatus: "publishing", targetAccountId: accountId }));
    let definitelyRefused = false;
    try {
      const res = await fetch("/api/social/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          assetId: asset.id,
          integrationId: accountId,
          content: asset.content,
          ...(asset.videoMediaId ? { videoMediaId: asset.videoMediaId } : asset.imageMediaIds !== undefined ? { imageMediaIds: asset.imageMediaIds } : { imageUrl: asset.imageUrl ?? config.imageUrl }),
          projectId: projectId || undefined,
          platform: asset.platform,
          accountName: targetAccount.name,
          requestId: createClientId(),
          expectedAuditId: asset.reviewStatus === "rejected" ? asset.submission?.auditId || undefined : undefined
        })
      });
      const data = await readJson<{ accepted?: boolean; error?: string; task?: DraftSubmissionTask }>(res);
      if (res.status !== 202 || !data.accepted || !isDraftSubmissionTask(data.task)) {
        definitelyRefused = res.status >= 400 && res.status < 500 && res.status !== 409;
        throw new Error(data.error || t("Publish failed"));
      }
      const task = data.task;
      const hasWarning = Boolean(task.warning);
      if (!isCurrentAttempt()) return { success: true, warning: hasWarning };
      updateAttempt(current => mergeDraftTask(current, task));
      if (announceResult) {
        const message = t("Draft queued.");
        setSubmissionNotice(hasWarning ? t(task.warning || "") : "");
        notify(message);
      }
      setPublishModalAsset(current => current?.id === asset.id ? null : current);
      return { success: true, warning: hasWarning };
    } catch (err) {
      if (!isCurrentAttempt()) return { success: false, warning: false };
      updateAttempt(current => ({
        ...current,
        publishStatus: definitelyRefused ? "failed" : "pending_unknown",
        publishError: definitelyRefused && err instanceof Error ? err.message : "Acceptance could not be confirmed. Refresh local status before submitting again."
      }));
      if (announceResult) notify(err instanceof Error ? err.message : t("Publish failed"));
      return { success: false, warning: false };
    } finally {
      acceptanceFlights.current.delete(asset.id);
      setAcceptingAssetIds(current => current.filter(identifier => identifier !== asset.id));
    }
  }

  async function batchSubmitDrafts() {
    if (!assets.length) {
      notify(t("There are no publishable assets."));
      return;
    }
    if (channelsLoading || channelsError) {
      notify(t(channelsLoading ? "Loading accounts..." : channelsError));
      return;
    }
    if (!socialAccounts.length) {
      notify(t("No social accounts are available. Connect one or ask an administrator to assign one."));
      return;
    }
    // Match strictly by platform. When a platform has multiple accounts across engines and the asset
    // has not been explicitly bound to one, skip it rather than blindly picking the first account.
    const matches = assets.map((asset) => {
      const candidates = getMatchingSocialAccounts(socialAccounts, asset.platform);
      const explicit = asset.targetAccountId
        ? candidates.find((candidate) => candidate.id === asset.targetAccountId)
        : undefined;
      if (asset.targetAccountId) return { asset, account: explicit, ambiguous: false };
      if (candidates.length === 1) return { asset, account: candidates[0], ambiguous: false };
      return { asset, account: undefined, ambiguous: candidates.length > 1 };
    });
    const ambiguousPlatforms = [...new Set(matches.filter(m => m.ambiguous).map(m => m.asset.platform))];
    const missingPlatforms = [...new Set(matches.filter(m => !m.account && !m.ambiguous).map(m => m.asset.platform))];
    if (ambiguousPlatforms.length) {
      notify(`${t("Skipped platforms with multiple accounts; choose an account per asset")}: ${ambiguousPlatforms.join(", ")}`);
    } else if (missingPlatforms.length) {
      notify(`${t("Skipped assets with no matching account")}: ${missingPlatforms.join(", ")}`);
    }
    const toSubmit = matches.filter((m): m is { asset: ContentAsset; account: SocialAccount; ambiguous: false } => Boolean(m.account));
    if (!toSubmit.length) return;
    const projectId = currentProjectRef.current;
    const projectEpoch = packSequence.current;
    const isCurrentBatch = () => currentProjectRef.current === projectId && packSequence.current === projectEpoch;
    setLoading("export");
    let submittedCount = 0;
    let warningCount = 0;
    let failedCount = 0;
    const queue = [...toSubmit];
    const acceptNext = async () => {
      while (queue.length && isCurrentBatch()) {
        const entry = queue.shift();
        if (!entry) break;
        const result = await submitDraft(entry.asset, entry.account.id, false);
        if (result.success) submittedCount += 1;
        else failedCount += 1;
        if (result.warning) warningCount += 1;
      }
    };
    await Promise.all([acceptNext(), acceptNext()]);
    if (!isCurrentBatch()) return;
    setLoading(null);
    const summary = `${t("Submissions accepted")}: ${submittedCount}. ${t("Failed")}: ${failedCount}. ${t("Skipped assets with no matching account")}: ${matches.length - toSubmit.length}. ${t("Notifications or status tracking need attention")}: ${warningCount}.`;
    setSubmissionNotice(warningCount ? `${summary} ${t("Do not resubmit successful drafts.")}` : "");
    notify(summary);
  }

  function updateSelectedAsset(field: keyof ContentAsset, value: string) {
    setSelectedAsset((asset) => asset ? { ...asset, [field]: value } : asset);
  }

  function togglePlatform(platform: Platform) {
    setSelectedPlatforms((current) => current.includes(platform) ? current.filter((item) => item !== platform) : [...current, platform]);
  }

  async function exportPackage() {
    if (!assets.length) {
      notify("Generate content before exporting.");
      return;
    }
    setLoading("export");
    try {
      const zip = new JSZip();
      zip.file("project.json", JSON.stringify({ config, exportedAt: new Date().toISOString() }, null, 2));
      zip.file("source/fact-pack.json", JSON.stringify(analysis, null, 2));
      for (const asset of assets) {
        const folder = asset.platform.replace("_", "-");
        const imageUrls = asset.imageMediaIds?.map(id => getImagePreviewUrl(id));
        zip.file(`${folder}/${asset.id}.md`, `# ${asset.title}\n\n${asset.content}\n\nCTA: ${asset.cta || "—"}\nFact IDs: ${asset.factIds.join(", ")}\n\n## ${t("Delivery notes")}\n\n${Object.entries(asset.meta || {}).map(([key, value]) => `### ${key}\n${typeof value === "string" ? value : JSON.stringify(value, null, 2)}`).join("\n\n")}`);
        zip.file(`${folder}/${asset.id}.json`, JSON.stringify({ ...asset, ...(imageUrls ? { imageUrls } : {}) }, null, 2));
        if (asset.imageMediaIds !== undefined) {
          const images = [];
          for (const [index, id] of asset.imageMediaIds.entries()) {
            const url = getImagePreviewUrl(id);
            const response = await fetch(`${url}?download=1`);
            if (!response.ok) throw new Error("Could not export an image attachment. Please try again.");
            const image = await response.blob();
            const extension = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as Record<string, string>)[image.type];
            if (!extension) throw new Error("Could not export an image attachment. Please try again.");
            const file = `${folder}/${asset.id}-images/${index + 1}-${id}.${extension}`;
            zip.file(file, image);
            images.push({ id, url, file });
          }
          zip.file(`${folder}/${asset.id}-images.json`, JSON.stringify(images, null, 2));
        }
      }
      const blob = await zip.generateAsync({ type: "blob" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${config.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "content-pack"}.zip`;
      link.click();
      URL.revokeObjectURL(url);
      notify("Content pack exported.");
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not export an image attachment. Please try again.");
    } finally {
      setLoading(null);
    }
  }

  function goTo(viewName: View) {
    if (imageUploadingRef.current || postDeletionLocation.current) return;
    if (viewName === "facts" && !analysis) {
      notify("Analyze an article first.");
      return;
    }
    if (viewName === "assets" && !assets.length) {
      notify("Generate content first.");
      return;
    }
    if (viewName === "posts") {
      setActivePostId("");
      setPostsComposing(false);
      setPostsInitialStatus("all");
    }
    setView(viewName);
  }

  const openPostsWithStatus = useCallback((status: PostsStatusFilter) => {
    if (imageUploadingRef.current || postDeletionLocation.current) return;
    setPostsInitialStatus(status);
    setActivePostId("");
    setPostsComposing(false);
    setView("posts");
  }, []);

  const openPost = useCallback((postId: string) => {
    if (imageUploadingRef.current || postDeletionLocation.current) return;
    setPostEditorSession(session => session + 1);
    setActivePostId(postId);
    setPostsComposing(false);
    setView("posts");
  }, []);

  // Stable callbacks for the manual-post views: the editor lists these in effect dependencies.
  const startNewPost = useCallback(() => {
    if (imageUploadingRef.current || postDeletionLocation.current) return;
    setPostEditorSession(session => session + 1);
    setActivePostId("");
    setPostsComposing(true);
    setView("posts");
  }, []);

  /**
   * The editor upgrades its own entry from "?compose=new" to the saved id, so the back button
   * returns to the list instead of re-opening an empty composer that could create a second post.
   */
  const handlePostOpened = useCallback((postId: string, newSession = false) => {
    if (newSession) setPostEditorSession(session => session + 1);
    window.history.replaceState({ polarisView: "posts" }, "", `/?view=posts&postId=${postId}`);
    if (postDeletionLocation.current) postDeletionLocation.current = window.location.href;
    setActivePostId(postId);
    setPostsComposing(false);
    setPostsRefreshToken(token => token + 1);
  }, []);

  const backToPosts = useCallback(() => {
    setActivePostId("");
    setPostsComposing(false);
    setView("posts");
  }, []);

  const openAccountsView = useCallback(() => {
    if (!imageUploadingRef.current && !postDeletionLocation.current) setView("accounts");
  }, []);
  const openWorkspaceView = useCallback(() => {
    if (!imageUploadingRef.current && !postDeletionLocation.current) setView("workspace");
  }, []);
  const markPostsSaved = useCallback(() => setPostsRefreshToken(token => token + 1), []);
  const refreshAccounts = useCallback(() => { void loadChannels(); }, [loadChannels]);

  return (
    <LocaleContext.Provider value={uiLanguage}><div className={`app-shell ${view === "overview" || view === "posts" ? "posts-surface" : ""}`}>
      <aside className="sidebar" inert={postDeletionPending || imageUploading}>
        <div className="brand-lockup">
          <div className="brand-copy">
            <div className="brand-name">POLARIS</div>
          </div>
          <span className="brand-short" aria-label="Polaris">P</span>
          <div className="sidebar-preferences" role="group" aria-label={t("Appearance")}>
            <ThemeToggle />
            <LanguageMenu language={uiLanguage} onChange={changeUiLanguage} />
          </div>
        </div>

        <div className="workspace-label">{t("WORKSPACE")}</div>
        <button className="workspace-switcher">
          <span className="workspace-avatar">W</span>
          <span className="workspace-copy"><strong>WikiGlobal</strong><small>{t("Growth team")}</small></span>
          <ChevronDown size={15} />
        </button>

        <nav className="main-nav">
          {navItems.map(({ id, label, icon: Icon }) => (
            <button key={id} className={`nav-item ${view === id ? "active" : ""}`} onClick={() => goTo(id)}>
              <Icon size={17} strokeWidth={view === id ? 2.3 : 1.8} />
              <span>{t(label)}</span>
              {id === "facts" && analysis && <span className="nav-count">{analysis.facts.length}</span>}
              {id === "assets" && assets.length > 0 && <span className="nav-count">{assets.length}</span>}
            </button>
          ))}
        </nav>

        <div className="sidebar-project">
          <div className="sidebar-section-title"><span>{t("RECENT PROJECT")}</span><button onClick={() => setView("workspace")}><Plus size={14} /></button></div>
          <button className={`project-mini ${view === "workspace" || view === "facts" || view === "assets" ? "selected" : ""}`} onClick={() => setView(analysis ? "assets" : "workspace")}>
            <span className="project-mini-icon"><Zap size={15} fill="currentColor" /></span>
            <span><strong>{config.name || t("New project")}</strong><small>{analysis ? t("In progress") : t("New project")}</small></span>
            <MoreHorizontal size={16} />
          </button>
        </div>

        <div className="sidebar-bottom">
          <button className={`nav-item ${view === "settings" ? "active" : ""}`} onClick={() => setView("settings")}><Settings2 size={17} /><span>{t("Settings")}</span></button>
          <div className="user-row"><div className="user-avatar">{initials(user.displayName)}</div><div><strong>{user.displayName}</strong><small>{user.username}</small></div><button className="icon-button" title={t("Sign out")} aria-label={t("Sign out")} onClick={signOut}><LogOut size={15} /></button></div>
        </div>
      </aside>

      <main className="main-area" inert={imageUploading}>
        <header className="topbar">
          <div className="breadcrumbs"><span>Growth OS</span><span className="slash">/</span><strong>{view === "overview" ? t("Overview") : view === "posts" ? t("Posts") : config.name || t("New project")}</strong></div>
        </header>

        <div className="content-wrap">
          {submissionNotice && <div className="info-banner" role="status"><TriangleAlert size={16} aria-hidden="true" /><span>{t(submissionNotice)}</span></div>}
          <ProjectStorage snapshot={{ schemaVersion: 1, config, sourceText, sourceName, sourcePending, importedSource: importedSource.current, editedConfig: [...editedConfig.current], analysis, assets: getPersistedAssets(assets), selectedPlatforms, threads, usedFallback, generationRun }} busy={loading !== null || rewriting || selectedAsset !== null} onRestore={restoreProject} onProjectChange={changeCurrentProject} hidden={view === "export" || view === "accounts" || view === "settings" || view === "overview" || view === "posts"} />
          {view === "overview" && (
            <OverviewView
              accounts={socialAccounts}
              accountsLoading={channelsLoading}
              accountsError={channelsError}
              onRefreshAccounts={refreshAccounts}
              onOpenAccounts={openAccountsView}
              onOpenPosts={openPostsWithStatus}
              onNewPost={startNewPost}
              onOpenWorkspace={openWorkspaceView}
              refreshToken={postsRefreshToken}
            />
          )}
          {view === "posts" && (postsComposing || activePostId ? (
            <PostEditorView
              key={postEditorSession}
              postId={postsComposing ? "new" : activePostId}
              accounts={socialAccounts}
              engines={engines}
              accountsLoading={channelsLoading}
              accountsError={channelsError}
              accountsPartialError={channelsPartialError}
              postizUiUrl={postizUiUrl}
              isAdmin={user.role === "admin"}
              onBack={backToPosts}
              onOpened={handlePostOpened}
              onSaved={markPostsSaved}
              onOpenAccounts={openAccountsView}
              onRefreshAccounts={refreshAccounts}
              onDeletionPendingChange={handlePostDeletionPending}
            />
          ) : (
            <PostsView
              isAdmin={user.role === "admin"}
              accounts={socialAccounts}
              accountsLoading={channelsLoading}
              accountsError={channelsError}
              initialStatus={postsInitialStatus}
              onOpenPost={openPost}
              onNewPost={startNewPost}
              onOpenAccounts={openAccountsView}
              refreshToken={postsRefreshToken}
            />
          ))}
          {view === "workspace" && (sourceError || sourcePending) && (
            <div className="info-banner" role="alert"><TriangleAlert size={18} /><div>{t(sourceError || "The new URL has not been imported. Fetch successfully, paste new text, or upload an article file first.")}<p>{t("Currently loaded source")}: {importedSource.current?.sourceUrl || sourceName || "—"}</p></div></div>
          )}
          {view === "workspace" && (
            <WorkspaceView
              config={config}
              updateConfig={updateConfig}
              sourceText={sourceText}
              setSourceText={editSourceText}
              sourceName={sourceName}
              loading={loading}
              selectedPlatforms={selectedPlatforms}
              togglePlatform={togglePlatform}
              handleFile={handleFile}
              analyzeArticle={analyzeArticle}
              hasAnalysis={Boolean(analysis)}
              goTo={goTo}
              fetchArticle={fetchArticle}
              downloadSource={downloadSource}
              sourcePending={sourcePending}
            />
          )}
          {view === "facts" && analysis && (
            <FactsView analysis={analysis} sourceText={sourceText} updateFact={updateFact} onGenerate={approveFactsAndGenerate} loading={loading} />
          )}
          {view === "assets" && (
            <AssetsView assets={assets} filteredAssets={filteredAssets} filter={assetFilter} setFilter={setAssetFilter} onOpen={openAsset} onPublish={(asset) => setPublishModalAsset(asset)} onGenerate={() => analysis && generateContent()} onExport={() => setView("export")} loading={loading} usedFallback={usedFallback} pendingPlatforms={pendingPlatforms} targetCount={selectedPlatforms.length} config={config} />
          )}
          {view === "export" && <ExportView assets={assets} submittedCount={assets.filter(asset => asset.publishStatus === "drafted").length} onExport={exportPackage} onBatchSubmitDrafts={batchSubmitDrafts} loading={loading} socialAccountsCount={socialAccounts.length} />}
          {view === "accounts" && <SocialAccountsView accounts={socialAccounts} engines={engines} configured={postizConfigured} uiUrl={postizUiUrl} loading={channelsLoading} error={channelsError} partialError={channelsPartialError} notice={connectionNotice} syncedAt={channelsSyncedAt} isAdmin={user.role === "admin"} onAddAccount={() => setConnectOpen(true)} onRefresh={loadChannels} />}
          {view === "settings" && <SettingsView canManageMembers={user.role === "admin"} postizConfigured={postizConfigured} engines={engines} socialAccounts={socialAccounts} onManageAccounts={() => setView("accounts")} />}
        </div>
      </main>

      {browserArticle && <div className="drawer-backdrop">
        <aside className="asset-drawer" role="dialog" aria-modal="true" aria-label={t("Article from your browser")}>
          <h2>{t("Article from your browser")}</h2>
          <p>{t("Confirm to replace the current source and clear its facts and assets. Nothing changes until you confirm.")}</p>
          <h3>{browserArticle.title}</h3>
          <p style={{ overflowWrap: "anywhere" }}>{browserArticle.sourceUrl}</p>
          <p>{browserArticle.text.length.toLocaleString()} {t("characters")}</p>
          <textarea aria-label={t("Article preview")} className="drawer-textarea" style={{ width: "100%" }} readOnly value={browserArticle.text} />
          <div className="drawer-footer">
            <button className="secondary-button" onClick={() => setBrowserArticle(null)}>{t("Cancel")}</button>
            <button className="primary-button" disabled={loading !== null} onClick={() => { importSource(browserArticle, "browser-import.json"); setBrowserArticle(null); setView("workspace"); notify(t("Article imported. Review the source before generating.")); }}>{t("Confirm article import")}</button>
          </div>
        </aside>
      </div>}

      {selectedAsset && viewAsset && (
        <div className="drawer-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) closeDrawer(); }}>
          <aside className="asset-drawer" style={{ maxWidth: 880 }}>
            <div className="drawer-header">
              <div><span className="eyebrow">{t("EDIT ASSET")}</span><h2>{t(PLATFORM_META[selectedAsset.platform].label)}</h2></div>
              <button className="icon-button" disabled={imageUploading} aria-label={t("Close editor")} onClick={closeDrawer}><X size={18} /></button>
            </div>
            <div className="drawer-meta" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span className="platform-chip" style={{ "--chip-accent": PLATFORM_META[selectedAsset.platform].accent } as React.CSSProperties}>
                {platformIcon(selectedAsset.platform)} {labelForAsset(selectedAsset, t)}
              </span>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <PublishBadge asset={selectedAsset} />
              </div>
            </div>

            <div className="drawer-mode-tabs" style={{ marginTop: 12 }}>
              <button type="button" className={`drawer-mode-tab ${drawerMode === "edit" ? "active" : ""}`} onClick={() => setDrawerMode("edit")}>
                ✍ {t("Edit draft")}
              </button>
              <button type="button" className={`drawer-mode-tab ${drawerMode === "preview" ? "active" : ""}`} disabled={imageUploading} onClick={() => setDrawerMode("preview")}>
                👁 {t("Live social preview")}
              </button>
            </div>

            {drawerMode === "preview" ? (
              <div style={{ padding: "16px 0", maxHeight: "calc(100vh - 220px)", overflowY: "auto" }}>
                <SocialPreview asset={viewAsset} imageUrl={viewAsset.videoMediaId ? "" : viewAsset.imageUrl ?? config.imageUrl} />
              </div>
            ) : (
            <div className="drawer-columns" ref={columnsAnchor}>
              <div className="drawer-col">
                <div className="col-head">
                  {candidates.length
                    ? <div className="preview-tabs" inert={imageUploading}><button className={previewIndex === null ? "active" : ""} onClick={() => setPreviewIndex(null)}>{t("Draft")}</button>{candidates.map((_, index) => <button key={index} className={previewIndex === index ? "active" : ""} onClick={() => setPreviewIndex(index)}>{t("Option")} {index + 1}</button>)}</div>
                    : <span className="eyebrow">{t("Draft")}</span>}
                  <span className="col-hint">{viewAsset.content.length.toLocaleString()} {t("characters")}</span>
                </div>
                {previewCandidate && <div className="preview-banner">
                  <strong>{t("Preview (not saved)")}</strong>
                  <p>{previewCandidate.changeSummary}</p>
                  <div className="preview-banner-actions"><button className="text-button" onClick={discardCandidates}>{t("Discard")}</button><button className="small-button" onClick={() => adoptCandidate(previewCandidate)}><Check size={14} /> {t("Use this option")}</button></div>
                </div>}
                <label className="field-label">{t("Title / internal name")}<input value={viewAsset.title} disabled={!!previewCandidate} onChange={(event) => updateSelectedAsset("title", event.target.value)} /></label>
                
                <AssetImageEditor
                  key={`${assetEditorSession}-${selectedAsset.id}-${previewIndex ?? "draft"}`}
                  value={viewAsset.videoMediaId || viewAsset.imageMediaIds !== undefined ? "" : viewAsset.imageUrl ?? config.imageUrl ?? ""}
                  imageMediaIds={viewAsset.imageMediaIds}
                  onImagesChange={imageMediaIds => setSelectedAsset(asset => asset?.id === selectedAsset.id ? { ...asset, imageMediaIds, imageUrl: "", videoMediaId: undefined } : asset)}
                  videoMediaId={viewAsset.videoMediaId}
                  originalImageUrl={config.imageUrl}
                  title={viewAsset.title}
                  disabled={!!previewCandidate || rewriting}
                  onChange={imageUrl => setSelectedAsset(asset => asset?.id === selectedAsset.id ? { ...asset, imageUrl, imageMediaIds: undefined, videoMediaId: undefined } : asset)}
                  onVideoChange={videoMediaId => setSelectedAsset(asset => asset?.id === selectedAsset.id ? { ...asset, videoMediaId: videoMediaId ?? undefined, imageMediaIds: undefined, imageUrl: "" } : asset)}
                  onBusyChange={handleAssetMediaBusy}
                />

                <label className="field-label">{t("Content")}<textarea className="drawer-textarea" value={viewAsset.content} disabled={!!previewCandidate} onChange={(event) => updateSelectedAsset("content", event.target.value)} /></label>
                <label className="field-label">{t("CTA")}<input value={viewAsset.cta || ""} disabled={!!previewCandidate} onChange={(event) => updateSelectedAsset("cta", event.target.value)} /></label>
                {viewAsset.deepLink !== undefined && <label className="field-label">{t("Deep link")}<input value={viewAsset.deepLink || ""} disabled={!!previewCandidate} onChange={(event) => updateSelectedAsset("deepLink", event.target.value)} /></label>}
                <div className="drawer-section"><div className="field-label">{t("Source references")}</div><div className="reference-list">{viewAsset.factIds.length ? viewAsset.factIds.map((id) => <span key={id} className="fact-reference"><ShieldCheck size={13} /> {id}</span>) : <span className="muted">{t("No references attached")}</span>}</div></div>
                {!!viewRiskFlags.length && <div className="info-banner"><div><strong>{t("Review before publishing")}</strong><ul>{viewRiskFlags.map((flag, index) => <li key={index}>{flag}</li>)}</ul></div></div>}
              </div>

              <div className="drawer-col rewrite-col" inert={imageUploading}>
                <div className="col-head"><span className="eyebrow">{t("AI REWRITE")}</span></div>

                {!!rewriteError && <div className="rewrite-error"><TriangleAlert size={15} /><div><strong>{t("The rewrite did not run")}</strong><p>{rewriteError}</p><button className="text-button" onClick={requestRewrite}>{t("Try again")}</button></div></div>}

                {!!activeThread.length && <div className="rewrite-thread">{activeThread.map((turn, index) => <div className={`thread-turn ${turn.role}`} key={`${turn.at}-${index}`}><span className="thread-role">{turn.role === "user" ? t("You") : "AI"}</span><p>{turn.text}</p></div>)}</div>}
                {rewriting
                  ? <div className="thread-thinking"><Loader2 className="spin" size={14} /> {t("Revising…")}</div>
                  : !activeThread.length && !candidates.length && <div className="thread-empty">{t("Ask for a specific change.")}</div>}

                <div className="preset-row">{presets.map((preset) => <button key={preset} className="preset-chip" onClick={() => setInstruction(t(preset))}>{t(preset)}</button>)}</div>
                <label className="field-label">{t("What should change?")}<textarea className="rewrite-input" value={instruction} onChange={(event) => setInstruction(event.target.value)} placeholder={t("e.g. Cut the first sentence and keep every number and date.")} /></label>
                <div className="composer-actions">
                  <label className="option-count">{t("Options")}<select aria-label={t("Options")} value={optionCount} onChange={(event) => setOptionCount(Number(event.target.value))}><option value={1}>1</option><option value={2}>2</option><option value={3}>3</option></select></label>
                  <button className="primary-button" onClick={requestRewrite} disabled={rewriting || !instruction.trim()}>{rewriting ? <><Loader2 className="spin" size={15} /> {t("Revising…")}</> : <><Wand2 size={15} /> {t("Generate options")}</>}</button>
                </div>
                {droppedTurns > 0 && <div className="thread-note"><History size={12} /> {t("Older messages are no longer included in rewrites.")}</div>}

                {!!candidates.length && <div className="candidate-section">
                  <div className="col-head"><span className="eyebrow">{t("OPTIONS TO REVIEW")}</span><button className="text-button" onClick={discardCandidates}>{t("Discard")}</button></div>
                  {candidates.map((candidate, index) => {
                    const delta = candidate.asset.content.length - selectedAsset.content.length;
                    return <div className={`candidate-card ${previewIndex === index ? "active" : ""}`} key={`${candidate.asset.id}-${index}`}>
                      <span className="candidate-label">{t("Option")} {index + 1}</span>
                      <p className="candidate-summary">{candidate.changeSummary}</p>
                      <div className="candidate-metrics">
                        <span className="metric-chip">{candidate.asset.content.length.toLocaleString()} {t("characters")}{delta !== 0 && ` (${delta > 0 ? "+" : "−"}${Math.abs(delta).toLocaleString()})`}</span>
                        <span className={`metric-chip ${candidate.issues.length ? "warn" : "ok"}`}>{candidate.issues.length ? `${candidate.issues.length} ${t("quality issues")}` : t("No quality issues")}</span>
                        <span className="metric-chip">{candidate.asset.factIds.length} {t("source refs")}</span>
                      </div>
                      {!!candidate.issues.length && <div className="candidate-issues"><strong><TriangleAlert size={12} /> {t("Still needs a look")}</strong><ul>{candidate.issues.map((issue, issueIndex) => <li key={issueIndex}>{issue}</li>)}</ul></div>}
                      <div className="candidate-actions"><button className="preview-button" onClick={() => setPreviewIndex(index)}>{t("Preview")}</button><button className="small-button" onClick={() => adoptCandidate(candidate)}><Check size={14} /> {t("Use this option")}</button></div>
                    </div>;
                  })}
                </div>}

                {!!selectedAsset.revisions?.length && <div className="revision-section">
                  <div className="col-head"><span className="eyebrow">{t("REVISION HISTORY")}</span><span className="col-hint">{selectedAsset.revisions.length} / {MAX_REVISIONS}</span></div>
                  {selectedAsset.revisions.map((record, index) => <div className="revision-row" key={`${record.at}-${index}`}>
                    <span className="revision-index">{index + 1}</span>
                    <span className="revision-copy"><strong>{record.instruction}</strong><small>{new Date(record.at).toLocaleString()}</small></span>
                    <button className="revert-button" onClick={() => revertRevision(index)}><RotateCcw size={12} /> {t("Undo")}</button>
                  </div>)}
                </div>}
              </div>
            </div>
            )}

            <div className="drawer-footer">
              <button className="secondary-button" disabled={imageUploading} onClick={closeDrawer}>{t("Cancel")}</button>
              <button type="button" className="secondary-button" style={{ color: "var(--text-strong)", borderColor: "var(--border-strong)", fontWeight: 700 }} disabled={imageUploading} onClick={() => { if (!imageUploadingRef.current) setPublishModalAsset(viewAsset); }}>
                <Send size={14} /> {t("Submit to Postiz draft")}
              </button>
              <button className="primary-button" onClick={saveAsset} disabled={imageUploading}><Check size={16} /> {t("Save changes")}</button>
            </div>
          </aside>
        </div>
      )}

      {publishModalAsset && (
        <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) setPublishModalAsset(null); }}>
          <div className="publish-dialog">
            <div className="dialog-header">
              <div>
                <h3>{PLATFORM_META[publishModalAsset.platform].label} · {t("Submit draft")}</h3>
              </div>
              <button className="icon-button" aria-label={t("Close")} onClick={() => setPublishModalAsset(null)}><X size={18} /></button>
            </div>
            <div className="dialog-body">
              {/* A div, not a label: a label forwards activation clicks from its non-interactive
                  contents to its first labelable child, so the account cards would press the
                  "Manage accounts" button instead of selecting an account. */}
              <div className="field-label">
                <span style={{ display: "flex", justifyContent: "space-between", alignItems: "center", width: "100%" }}>
                  {t("Select target social account")}
                  <span style={{ display: "inline-flex", gap: 6 }}>
                    <button type="button" className="small-button" onClick={() => setConnectOpen(true)} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <Plus size={13} /> {t("Manage accounts")}
                    </button>
                    <button type="button" className="small-button" onClick={() => void loadChannels()} style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                      <RefreshCw size={13} /> {t("Refresh")}
                    </button>
                  </span>
                </span>
                {channelsLoading ? (
                  <div className="info-banner" role="status" style={{ marginTop: 6 }}><span>{t("Loading accounts...")}</span></div>
                ) : channelsError ? (
                  <div className="info-banner" role="alert" style={{ marginTop: 6 }}><span>{t("Account list unavailable")}: {t(channelsError)}</span></div>
                ) : !matchingAccounts.length ? (
                  <div className="info-banner" style={{ marginTop: 6 }}>
                    <span>
                      {postizConfigured
                        ? t("No available accounts for this platform. Connect an account or ask an administrator to assign one, then refresh.")
                        : t("Postiz is not configured on the server. Set POSTIZ_API_URL and POSTIZ_API_KEY.")}
                    </span>
                  </div>
                ) : (
                  <div className="account-select-grid" style={{ marginTop: 6 }}>
                    {matchingAccounts.map((account) => {
                      const isSelected = effectiveSelectedAccountId === account.id;
                      const canonical = account.platform ?? normalizeSocialPlatform(account.identifier);
                      const hasSameNameSibling = matchingAccounts.filter((other) => other.name.trim().toLowerCase() === account.name.trim().toLowerCase()).length > 1;
                      return (
                        <div
                          key={account.id}
                          className={`account-option-card ${isSelected ? "selected" : ""}`}
                          onClick={() => setSelectedAccountId(account.id)}
                        >
                          {account.picture ? (
                            <img src={account.picture} alt={account.name} className="account-avatar-img" />
                          ) : (
                            <div className="account-avatar-img" style={{ display: "grid", placeItems: "center", fontWeight: 700, fontSize: 12 }}>
                              {account.name.slice(0, 1).toUpperCase()}
                            </div>
                          )}
                          <div className="account-info">
                            <strong>{account.name}</strong>
                            <span>{(canonical || account.identifier).toUpperCase()}{(hasSameNameSibling || engines.length > 1) && account.engineLabel ? ` · ${account.engineLabel}` : ""}</span>
                          </div>
                          {isSelected && <Check size={16} color="#18181b" />}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {preferredAccountId && !effectiveSelectedAccountId && matchingAccounts.length > 0 && !channelsLoading && !channelsError && (
                <div className="info-banner" role="alert">{t("Select an available account for this platform.")}</div>
              )}
              {publishModalAsset.publishStatus === "publishing" && <p className="submission-status" role="status"><Loader2 size={14} className="spin" aria-hidden="true" />{t("Processing draft…")}</p>}
              {publishModalAsset.publishError && <div className="info-banner" role="alert">{t(publishModalAsset.publishError)}</div>}
              {publishModalAsset.submissionTask?.warning && <div className="info-banner" role="status">{t(publishModalAsset.submissionTask.warning)}</div>}

              {publishHistory.length > 0 && (
                <label className="field-label" style={{ marginTop: 10 }}>
                  {t("Publish history for this asset")}
                  <div style={{ marginTop: 6, display: "grid", gap: 6, fontSize: 12 }}>
                    {publishHistory.map((entry) => (
                      <div key={entry.id} style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                          <strong>{entry.accountName}</strong>
                          <PublishBadge asset={{ publishStatus: entry.status, reviewStatus: entry.reviewStatus, rejectedDetectedAt: entry.rejectedDetectedAt ?? undefined }} />
                        </div>
                        <div style={{ color: "var(--text-muted)" }}>
                          {new Date(entry.createdAt).toLocaleString()} · {entry.publishedByName}
                          {entry.scheduledAt ? ` · ${t("Scheduled at")} ${new Date(entry.scheduledAt).toLocaleString()}` : ""}
                        </div>
                        {entry.publishedUrl && <a href={entry.publishedUrl} target="_blank" rel="noreferrer" style={{ textDecoration: "underline" }}>{t("View published post")}</a>}
                        {entry.error && <div style={{ color: "var(--danger-text)" }}>{t(entry.error)}</div>}
                      </div>
                    ))}
                  </div>
                </label>
              )}
            </div>
            <div className="dialog-footer">
              <button className="secondary-button" onClick={() => setPublishModalAsset(null)}>{t("Close")}</button>
              <button className="primary-button" disabled={publishing || channelsLoading || Boolean(channelsError) || !effectiveSelectedAccountId} onClick={() => submitDraft(publishModalAsset, effectiveSelectedAccountId)}>
                {publishing ? <><Loader2 className="spin" size={15} /> {t("Submitting…")}</> : <><Send size={15} /> {t("Submit draft")}</>}
              </button>
            </div>
          </div>
        </div>
      )}

      <ConnectAccountsDialog
        open={connectOpen}
        onClose={() => setConnectOpen(false)}
        configured={postizConfigured}
        oauthConfigured={postizOAuthConfigured}
        engines={engines}
        loading={channelsLoading}
        uiUrl={postizUiUrl}
        accounts={socialAccounts}
        error={channelsError}
        onRefresh={loadChannels}
        canUsePostizUi={user.role === "admin"}
        currentView={view}
      />

      {toast && <div className="toast"><CheckCircle2 size={17} /> {t(toast)}</div>}
    </div></LocaleContext.Provider>
  );
}

function WorkspaceView({
  config, updateConfig, sourceText, setSourceText, sourceName, loading, selectedPlatforms, togglePlatform, handleFile, analyzeArticle, hasAnalysis, goTo, fetchArticle, downloadSource, sourcePending
}: {
  config: ProjectConfig;
  updateConfig: (field: keyof ProjectConfig, value: string) => void;
  sourceText: string;
  setSourceText: (value: string) => void;
  sourceName: string;
  loading: string | null;
  selectedPlatforms: Platform[];
  togglePlatform: (platform: Platform) => void;
  handleFile: (event: ChangeEvent<HTMLInputElement>) => void;
  analyzeArticle: () => void;
  hasAnalysis: boolean;
  goTo: (view: View) => void;
  fetchArticle: () => void;
  downloadSource: () => void;
  sourcePending: boolean;
}) {
  const t = useTranslation();
  const [inputMode, setInputMode] = useState<"url" | "text">("url");
  const [showAdvanced, setShowAdvanced] = useState(false);
  return (
    <>
      <div className="workspace-hero">
        <div className="workspace-hero-content">
          <div className="eyebrow">{t("CONTENT GROWTH WORKSPACE")} · V1</div>
          <h1>{t("From one original article to a full-channel social media matrix")}</h1>
          <p>{t("Turn an article into drafts for your social channels.")}</p>
        </div>
      </div>

      <section className="panel source-panel">
        <div className="section-heading">
          <div><span className="step-number">01</span><div className="heading-copy"><h2>{t("Import the source article")}</h2><p>{t("Fetch a public article URL, paste the article text, or upload a document.")}</p></div></div>
          <div className="heading-links">
            <a className="compact-tool-btn" href="/downloads/polaris-article-import.zip" download title={t("Install once, open the article in your own browser, preview and send it here. No server fetch required.")}>
              <Download size={11} /> <span>{t("Browser extension")}</span>
            </a>
            <button type="button" className="compact-tool-btn" onClick={downloadSource} disabled={!sourceText.trim() || sourcePending} title={t("Export after a successful local fetch, then upload this JSON on the deployed site. This exports the source article, not generated assets.")}>
              <Download size={11} /> <span>{t("Export article JSON")}</span>
            </button>
          </div>
        </div>

        <div style={{ marginBottom: 16 }}>
          <div className="segmented-tabs">
            <button type="button" className={`segmented-tab ${inputMode === "url" ? "active" : ""}`} onClick={() => setInputMode("url")}>
              <Link2 size={14} /> {t("Fetch from URL")}
            </button>
            <button type="button" className={`segmented-tab ${inputMode === "text" ? "active" : ""}`} onClick={() => setInputMode("text")}>
              <FileText size={14} /> {t("Paste text / upload document")}
            </button>
          </div>
        </div>
        {inputMode === "url" ? (
          <div className="url-import">
            <div className="url-import-icon"><Link2 size={17} /></div>
            <div className="url-import-body"><div className="url-import-label"><strong>{t("Fetch from an article URL")}</strong><span>{t("Text and lead image extracted automatically")}</span></div><div className="url-input-row"><input value={config.sourceUrl} onChange={(event) => updateConfig("sourceUrl", event.target.value)} placeholder="https://example.com/your-article" /><button className="primary-button" onClick={fetchArticle} disabled={loading === "fetch"}>{loading === "fetch" ? <><Loader2 className="spin" size={14} /> {t("Fetching…")}</> : <><Link2 size={14} /> {t("Fetch article")}</>}</button></div></div>
          </div>
        ) : (
        <div className="source-grid" style={{ gridTemplateColumns: "minmax(0, 1fr)" }}>
          <div className="dropzone-wrap">
            <label className={`dropzone ${sourceName ? "has-file" : ""}`}>
              <input type="file" accept=".docx,.json" onChange={handleFile} />
              <div className="upload-icon">{loading === "parse" ? <Loader2 className="spin" size={22} /> : sourceName ? <Check size={22} /> : <CloudUpload size={22} />}</div>
              <strong>{sourceName || "Drop a DOCX here, or browse"}</strong>
              <span>{sourceName ? `${sourceText.length.toLocaleString()} ${t("characters imported")}` : t("DOCX or crawler JSON · up to 8 MB")}</span>
              {!sourceName && <span className="browse-link">{t("Choose file")} <ArrowRight size={13} /></span>}
            </label>
            <div className="or-divider"><span>{t("or paste article text")}</span></div>
            <textarea className="source-textarea" placeholder={t("Paste the full article here…")} value={sourceText} onChange={(event) => setSourceText(event.target.value)} />
            <div className="textarea-footer"><span>{sourceText.length.toLocaleString()} {t("characters")}</span></div>
          </div>
        </div>
        )}

        {(config.title || config.imageUrl || sourceText) && (
          <div className="article-meta-card">
            <div className="article-meta-grid">
              <div className="article-meta-title-col">
                <label className="field-label"><span>{t("Article title")}</span><input value={config.title} onChange={(e) => updateConfig("title", e.target.value)} placeholder={t("Enter or check the article title")} /></label>
              </div>
              {config.imageUrl && (
                <div className="article-meta-image-col">
                  <div className="article-lead-thumb">
                    <img src={config.imageUrl} alt="Lead" referrerPolicy="no-referrer" />
                    <span className="thumb-badge">{t("Original lead image")}</span>
                  </div>
                </div>
              )}
            </div>

            <div className="article-meta-footer">
              <button type="button" className="advanced-toggle-btn" onClick={() => setShowAdvanced(!showAdvanced)}>
                <Settings2 size={12} /> {t(showAdvanced ? "Collapse advanced settings ▲" : "Expand advanced settings (category, language, audience, CTA) ▼")}
              </button>
            </div>

              {showAdvanced && (
          <div className="config-column">
            <div className="input-grid">
              <label className="field-label">{t("Project name")}<input value={config.name} onChange={(event) => updateConfig("name", event.target.value)} placeholder={t("e.g. Gold regulation launch")} /></label>
              <label className="field-label">{t("Article title")}<input value={config.title} onChange={(event) => updateConfig("title", event.target.value)} placeholder={t("Working headline")} /></label>
              <label className="field-label">{t("Category")}<select aria-label={t("Category")} value={config.category} onChange={(event) => updateConfig("category", event.target.value)}><option value="">{t("Select category")}</option><option value="Market news">{t("Market news")}</option><option value="Commodities">{t("Commodities")}</option><option value="Gold">{t("Gold")}</option><option value="Forex">{t("Forex")}</option><option value="Broker">{t("Broker")}</option><option value="Scam alert">{t("Scam alert")}</option><option value="KOL LIVE">{t("KOL LIVE")}</option><option value="Point Mall">{t("Point Mall")}</option></select></label>
              <label className="field-label">{t("Language")}<select aria-label={t("Language")} value={config.language} onChange={(event) => updateConfig("language", event.target.value as ProjectConfig["language"])}><option value="en">{t("English")}</option><option value="vi">{t("Vietnamese")}</option><option value="zh">{t("Chinese")}</option><option value="th">{t("Thai")}</option></select><span className="optional">{t("LinkedIn is always English")}</span></label>
              <label className="field-label full-field">{t("Target audience")}<input value={config.audience} onChange={(event) => updateConfig("audience", event.target.value)} placeholder={t("Who should care about this?")} /></label>
              <label className="field-label full-field">{t("Primary CTA")}<input value={config.cta} onChange={(event) => updateConfig("cta", event.target.value)} placeholder={t("Read the full breakdown")} /></label>
              <label className="field-label full-field">{t("Website URL")} <span className="optional">{t("optional")}</span><input value={config.websiteUrl} onChange={(event) => updateConfig("websiteUrl", event.target.value)} placeholder={t("Add after the article goes live")} /></label>
              <label className="field-label full-field">{t("Image URL")}<input value={config.imageUrl || ""} onChange={e => updateConfig("imageUrl", e.target.value)} placeholder="https://..." /></label>
            </div>
          </div>
              )}
          </div>
        )}
      </section>

      <section className="panel distribution-panel">
        <div className="section-heading"><div><span className="step-number">02</span><div className="heading-copy"><h2>{t("Select publishing platforms")}</h2><p>{t("Every platform gets native formatting with the article's lead image.")}</p></div></div><span className="selection-count">{selectedPlatforms.length} / {DEFAULT_PLATFORMS.length} {t("selected")}</span></div>
        <div className="platform-selection">
          {platformGroups.map((group) => <div className="platform-group" key={group.label}><div className="platform-options">{group.platforms.map((platform) => { const meta = PLATFORM_META[platform]; const selected = selectedPlatforms.includes(platform); return <button key={platform} type="button" aria-pressed={selected} className={`platform-option ${selected ? "selected" : ""}`} onClick={() => togglePlatform(platform)}><span className="platform-icon" style={{ "--platform-accent": meta.accent } as React.CSSProperties}>{platformIcon(platform)}</span><span>{t(meta.label)}</span>{selected && <Check size={14} className="option-check" />}</button>; })}</div></div>)}
        </div>
        <div className="panel-actions"><button className="primary-button large" style={{ marginLeft: "auto" }} onClick={analyzeArticle} disabled={loading !== null}>{loading === "analyze" ? <><Loader2 className="spin" size={17} /> {t("Preparing source references…")}</> : <><Sparkles size={17} /> {t("Generate social drafts")} <ArrowRight size={16} /></>}</button></div>
        {hasAnalysis && <button className="existing-analysis" onClick={() => goTo("facts")}>{t("View source references (optional)")} <ArrowRight size={14} /></button>}
      </section>

    </>
  );
}

function FactsView({ analysis, sourceText, updateFact, onGenerate, loading }: { analysis: SourceAnalysis; sourceText: string; updateFact: (id: string, patch: Partial<FactItem>) => void; onGenerate: () => void; loading: string | null }) {
  const t = useTranslation();
  const [scope, setScope] = useState("all");
  const [limit, setLimit] = useState(10);
  const rank = { high: 0, medium: 1, low: 2 };
  const filtered = analysis.facts.filter(fact => scope === "all" || (scope === "pending" ? !fact.verified : fact.riskLevel === "high"));
  const ordered = [...filtered].sort((a, b) => rank[a.riskLevel] - rank[b.riskLevel]);
  const displayed = ordered.slice(0, limit);
  const usableConfirmed = analysis.facts.filter(fact => fact.verified && fact.usableOnSocial).length;

  return (
    <>
      <div className="page-heading compact-heading">
        <div>
          <div className="eyebrow">{t("STEP 01 / SOURCE CONTROL")}</div>
          <h1>{t("Source references")}</h1>
          <p>{t("Changes apply when you regenerate.")}</p>
        </div>
        <div className="fact-progress">
          <div className="progress-number">{usableConfirmed}</div>
          <div><strong>{t("Confirmed for generation")}</strong></div>
        </div>
      </div>

      <div className="facts-layout">
        <div className="facts-main">
          <div className="summary-card">
            <div className="summary-top"><span className="eyebrow">{t("AI SOURCE BRIEF")}</span><span className="confidence-pill"><span className="status-dot" /> {t("Needs review")}</span></div>
            <h2>{analysis.summaryShort}</h2>
            <p>{analysis.summaryLong}</p>
            <div className="keyword-row">{Array.from(new Set(analysis.keyTerms)).slice(0, 8).map((term) => <span key={term}><Hash size={12} />{term}</span>)}</div>
          </div>

          <div className="facts-list-header">
            <div><h2>{t("Source candidates")}</h2><span>{analysis.facts.length} {t("extracted from")} {sourceText.length.toLocaleString()} {t("source characters")}</span></div>
            <button className="small-button" disabled={!displayed.length} onClick={() => displayed.forEach((fact) => updateFact(fact.id, { verified: true }))}><Check size={14} /> {t("Confirm displayed facts")}</button>
          </div>

          <label className="field-label">{t("Review scope")}<select value={scope} onChange={event => { setScope(event.target.value); setLimit(10); }}>
            <option value="all">{t("All candidates")}</option><option value="pending">{t("Unconfirmed only")}</option><option value="high">{t("High attention")}</option>
          </select></label>
          <p className="config-source-note">{displayed.length} / {filtered.length} · {usableConfirmed} {t("Confirmed for generation")}</p>
          <div className="facts-list">
            {displayed.map((fact) => (
              <div className={`fact-row ${fact.verified ? "verified" : ""}`} key={fact.id}>
                <button aria-label={`${t("Confirm fact")} ${fact.id}`} aria-pressed={fact.verified} className={`fact-checkbox ${fact.verified ? "checked" : ""}`} onClick={() => updateFact(fact.id, { verified: !fact.verified })}>
                  {fact.verified && <Check size={14} />}
                </button>
                <div className="fact-content">
                  <div className="fact-row-top">
                    <span className="fact-id">{fact.id}</span>
                    <span className={`fact-type ${fact.type}`}>{t(fact.type)}</span>
                    <span className={`risk-label ${fact.riskLevel}`}>{fact.riskLevel === "low" ? t("Low risk") : fact.riskLevel === "medium" ? t("Review") : t("High attention")}</span>
                    <span className="fact-location">{fact.sourceLocation}</span>
                  </div>
                  <p className="fact-compact-text">{fact.text}</p>
                  <details className="fact-details"><summary>{t("View source and edit")}</summary>
                  <input className="fact-input" value={fact.text} onChange={(event) => updateFact(fact.id, { text: event.target.value, verified: false })} />
                  <div className="source-excerpt"><BookOpen size={13} /><span>“{fact.sourceExcerpt}”</span></div>
                  <label className="social-toggle"><input type="checkbox" checked={fact.usableOnSocial} onChange={(event) => updateFact(fact.id, { usableOnSocial: event.target.checked })} /><span className="toggle-ui" /> {t("Usable in social outputs")}</label>
                  </details>
                </div>
              </div>
            ))}
          </div>
          {displayed.length < filtered.length && <button className="secondary-button" onClick={() => setLimit(current => current + 10)}>{t("Show 10 more")}</button>}
          {!displayed.length && <p className="config-source-note">{t("No facts match this filter.")}</p>}
        </div>

        <aside className="facts-aside">
          {analysis.riskFlags.length > 0 && <div className="aside-card risk-card">
            <div className="aside-card-title"><span className="risk-dot" /> {t("Review before publishing")}</div>
            <ul>{Array.from(new Set(analysis.riskFlags)).map((flag) => <li key={flag}>{flag}</li>)}</ul>
          </div>}
          <div className="aside-card next-card">
            <span className="eyebrow">{t("NEXT STEP")}</span>
            <h3>{t("Build the distribution pack")}</h3>
            <p>{usableConfirmed} {t("Confirmed for generation")}</p>
            <button className="primary-button full" onClick={onGenerate} disabled={loading === "generate" || !usableConfirmed}>
              {loading === "generate" ? <><Loader2 className="spin" size={16} /> {t("Generating pack…")}</> : <><Sparkles size={16} /> {t("Generate confirmed facts")} <ArrowRight size={15} /></>}
            </button>
          </div>
        </aside>
      </div>
    </>
  );
}

function AssetsView({ assets, filteredAssets, filter, setFilter, onOpen, onPublish, onGenerate, onExport, loading, usedFallback, pendingPlatforms, targetCount, config }: { assets: ContentAsset[]; filteredAssets: ContentAsset[]; filter: Platform | "all"; setFilter: (value: Platform | "all") => void; onOpen: (asset: ContentAsset, mode?: "edit" | "preview") => void; onPublish: (asset: ContentAsset) => void; onGenerate: () => void; onExport: () => void; loading: string | null; usedFallback: boolean; pendingPlatforms: Platform[]; targetCount: number; config: ProjectConfig }) {
  const t = useTranslation();
  const counts = assets.reduce<Record<string, number>>((result, asset) => { result[asset.platform] = (result[asset.platform] || 0) + 1; return result; }, {});
  const cardImage = (asset: ContentAsset) => asset.imageMediaIds !== undefined ? asset.imageMediaIds[0] ? getImagePreviewUrl(asset.imageMediaIds[0], "thumb") : "" : asset.videoMediaId ? "" : asset.imageUrl ?? config.imageUrl;

  const pendingForView = pendingPlatforms.filter((platform) => filter === "all" || platform === filter);
  const generating = pendingPlatforms.length > 0;
  return (
    <>
      <div className="page-heading compact-heading assets-heading"><div><div className="eyebrow">{t("STEP 02 / DISTRIBUTION PACK")}</div><h1>{t("Your content")} <em>{t("orbit.")}</em></h1><p>{t("Edit, preview and submit your social drafts.")}</p></div><div className="heading-actions"><button className="secondary-button" onClick={onGenerate} disabled={loading === "generate"}>{loading === "generate" ? <><Loader2 className="spin" size={15} /> {t("Generating…")}</> : <><RefreshCw size={15} /> {t("Regenerate")}</>}</button><button className="primary-button" onClick={onExport}><Download size={15} /> {t("Export pack")}</button></div></div>
      {generating && <div className="info-banner generating-banner"><Loader2 className="spin" size={16} /><span><strong>{t("Generating…")}</strong> {pendingPlatforms.length} / {targetCount} {t("channels remaining")}</span></div>}
      {usedFallback && !generating && <div className="info-banner" role="status"><TriangleAlert size={16} /><span>{t("Some drafts use local templates instead of AI. Review before use.")}</span></div>}
      <div className="asset-toolbar"><div className="asset-tabs"><button className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")}>{t("All assets")} <span>{assets.length}</span></button>{Object.entries(counts).map(([platform, count]) => <button key={platform} className={filter === platform ? "active" : ""} onClick={() => setFilter(platform as Platform)}>{t(PLATFORM_META[platform as Platform].short)} <span>{count}</span></button>)}</div></div>
      {(filteredAssets.length || pendingForView.length) ? <div className="assets-grid">{filteredAssets.map((asset) => {
        const meta = PLATFORM_META[asset.platform];
        const img = cardImage(asset);
        return <article className="asset-card" key={asset.id}><div className="asset-card-top"><span className="platform-chip" style={{ "--chip-accent": meta.accent } as React.CSSProperties}>{platformIcon(asset.platform)} {t(meta.label)}</span><PublishBadge asset={asset} /></div><div className="asset-card-title-row"><h3>{asset.title}</h3></div>{asset.videoMediaId && !asset.imageMediaIds?.length ? <button type="button" className="asset-card-media asset-card-video" onClick={() => onOpen(asset, "preview")} aria-label={t("Post video")}><Video size={30} aria-hidden="true" /><span>MP4</span></button> : img && <div className="asset-card-media" onClick={() => onOpen(asset, "preview")} title={t("Click to preview the real social layout")}><img src={img} alt={asset.title} referrerPolicy="no-referrer" onError={(e) => { (e.currentTarget as HTMLElement).style.display = "none"; }} />{(asset.imageMediaIds?.length ?? 0) > 1 && <span className="asset-image-count">{asset.imageMediaIds?.length} {t("images")}</span>}</div>}<p className="asset-preview">{asset.content}</p><div className="asset-card-footer"><span className="source-link"><ShieldCheck size={13} /> {asset.factIds.length} {t("source refs")}</span><div className="card-actions" style={{ gap: 6 }}><button className="small-button" onClick={() => onOpen(asset, "preview")}>{t("Preview")}</button><button className="small-button" onClick={() => onOpen(asset, "edit")}>{t("Edit")}</button><button className="small-button" style={{ color: "var(--text-strong)", background: "var(--surface-muted)", fontWeight: 700 }} onClick={() => onPublish(asset)}><Send size={12} /> {t("Submit draft")}</button></div></div></article>;
      })}{pendingForView.map((platform) => <article className="asset-card skeleton" key={`pending-${platform}`}><div className="asset-card-top"><span className="platform-chip" style={{ "--chip-accent": PLATFORM_META[platform].accent } as React.CSSProperties}>{platformIcon(platform)} {t(PLATFORM_META[platform].label)}</span></div><div className="skeleton-line" /><div className="skeleton-line short" /><div className="skeleton-line" /><span className="asset-type-label">{t("Generating…")}</span></article>)}</div> : <div className="empty-state"><Layers3 size={28} /><h3>{t("No assets in this view")}</h3><p>{t("Choose another filter or generate the distribution pack again.")}</p></div>}
    </>
  );
}

function ExportView({ assets, submittedCount, onExport, onBatchSubmitDrafts, loading, socialAccountsCount }: { assets: ContentAsset[]; submittedCount: number; onExport: () => void; onBatchSubmitDrafts: () => void; loading: string | null; socialAccountsCount: number }) {
  const t = useTranslation();
  const channels = new Set(assets.map((asset) => asset.platform)).size;
  return (
    <>
      <div className="page-heading compact-heading">
        <div>
          <div className="eyebrow">{t("STEP 03 / HANDOFF")}</div>
          <h1>{t("Ready for")} <em>{t("distribution.")}</em></h1>
          <p>{t("Download a package or submit your drafts.")}</p>
        </div>
        <div className="export-actions">
          <button className="secondary-button" onClick={onExport} disabled={!assets.length || loading === "export"}><Download size={15} /> {t("Download ZIP")}</button>
          <button className="primary-button" onClick={onBatchSubmitDrafts} disabled={!assets.length || loading === "export"}><Send size={15} /> {t("Submit all as Postiz drafts")}</button>
        </div>
      </div>
      <div className="export-summary">
        <div className="export-summary-main">
          <div className="export-icon"><Download size={25} /></div>
          <div>
            <span className="eyebrow">{t("CONTENT PACKAGE")}</span>
            <h2>{assets.length} {t(assets.length === 1 ? "asset" : "assets")} · {channels} {t(channels === 1 ? "channel" : "channels")}</h2>
            <p>{t("Source references and editable drafts.")}</p>
          </div>
        </div>
        <div className="export-stats">
          <div><strong>{submittedCount}</strong><span>{t("Submitted drafts")}</span></div>
          <div><strong>{assets.length - submittedCount}</strong><span>{t("Unpublished")}</span></div>
          <div><strong>{channels}</strong><span>{t("channels")}</span></div>
          <div><strong>{socialAccountsCount}</strong><span>{t("Managed accounts")}</span></div>
        </div>
      </div>
    </>
  );
}

function SettingsView({ canManageMembers, postizConfigured, engines = [], socialAccounts, onManageAccounts }: { canManageMembers: boolean; postizConfigured: boolean; engines?: EngineHealth[]; socialAccounts: SocialAccount[]; onManageAccounts: () => void }) {
  const t = useTranslation();
  return <><div className="page-heading compact-heading"><div><div className="eyebrow">{t("WORKSPACE SETTINGS")}</div><h1>{t("Keep the system")} <em>{t("on-brand.")}</em></h1><p>{t("System settings and third-party platform connection status.")}</p></div></div><div className="settings-grid"><div className="settings-card"><div className="settings-card-icon" style={{ background: "#27272a", color: "#fff" }}><Send size={18} /></div><h2>{t("Postiz social account hosting")}</h2><p>{postizConfigured ? t("Connected to the Postiz instance; submitted drafts wait there for review.") : t("Set POSTIZ_API_URL and POSTIZ_API_KEY in the environment.")}</p>{engines.length > 0 && <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>{engines.map((engine) => <span key={engine.id} className="platform-chip" style={{ fontSize: 11 }}>{engine.label}: {engine.ok ? `${engine.accountCount ?? 0} ${t("connected")}` : t("Unavailable")}</span>)}</div>}<div style={{ marginTop: 10, fontSize: 12 }}><strong>{t(canManageMembers ? "All social accounts" : "My social accounts")} ({socialAccounts.length})：</strong>{socialAccounts.length > 0 ? (<div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>{socialAccounts.map(acc => (<span key={acc.id} className="platform-chip" style={{ fontSize: 11 }}>{acc.name} ({acc.platform || acc.identifier})</span>))}</div>) : (<div style={{ color: "var(--text-muted)", marginTop: 4 }}>{t(canManageMembers ? "No social accounts yet. Connect a platform in Postiz." : "No accounts available. Connect one or ask an administrator to assign one.")}</div>)}</div><div style={{ marginTop: 14, display: "flex", gap: 8 }}><button type="button" className="secondary-button" onClick={onManageAccounts}><RefreshCw size={13} /> {t("Manage accounts")}</button></div></div><div className="settings-card"><div className="settings-card-icon"><Sparkles size={18} /></div><h2>{t("Brand voice")}</h2><p>{t("Clear, evidence-led, approachable. Never sensational or investment-advisory.")}</p><button className="secondary-button">{t("Edit voice")} <ArrowRight size={14} /></button></div><div className="settings-card"><div className="settings-card-icon"><ShieldCheck size={18} /></div><h2>{t("Safety rules")}</h2><p>{t("Financial, broker, legal and regulatory claims always require human approval.")}</p><button className="secondary-button">{t("Manage rules")} <ArrowRight size={14} /></button></div>{canManageMembers && <MembersPanel canManageMembers={canManageMembers} />}{canManageMembers === true && <FeishuSettingsPanel canManageMembers={canManageMembers} />}</div></>;
}

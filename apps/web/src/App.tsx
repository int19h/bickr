import { isOwnerEdit, type OwnerEdit } from "@bickr/shared/owner-edit";
import { OwnerEditSaveError, ownerEditResponse } from "./components/owner-edit";
import { DiscordInvite } from "./components/discord-invite";
import {
	localizedText,
	publicWorldListSummary,
	type AuthProvider,
	type BotGroupList,
	type BotListItem,
	type OwnedBotListItem,
	type BotGroupListMember,
	type BotSummary,
	type BotTickSpreadOutcome,
	type ShortBotGroupReply,
	type AccountDeletionResult,
	type CommentDocument,
	type CreateForumInput,
	type CreateWorldInput,
	type ForumSummary,
	type HumanNotification,
	type HumanNotificationListScope,
	type HumanNotificationPatch,
	type HumanNotificationReadAnchor,
	type HumanNotificationReadScope,
	type HumanSubscription,
	type HumanSubscriptionScope,
	type HumanSubscriptionTreeResponse,
	type PublicBotSummary,
	type PublicParticipantDetail,
	type PublicUser,
	type PublicWorldListSummary,
	type ThreadDocument,
	type ThreadSummary,
	type UpdateBotInput,
	type UpdateUserProfileInput,
	type UpdateWorldInput,
	type UserProfile,
	type WorldSummary,
} from "@bickr/shared/model";
import type { MouseEvent as ReactMouseEvent } from "react";
import {
	Suspense,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { api } from "./api";
import { applyAccountDeletionResult } from "./profile-deletion";
import {
	adjustWorldCounts,
	botGroupWithBots,
	hasOwn,
	publicUserFromProfile,
	renameThreadDocuments,
	profileWithPreservedTranslationInference,
	sortBotsForCascadeDelete,
	throwApiError,
	translationContextValue,
	updateThreadDocumentAuthorAvatar,
	visibleForums,
	worldAvatarMembersPromptSizeTitle,
} from "./app-records";
import {
	canonicalizeCurrentPath,
	clientRouteTitle,
	currentLocationPath,
	isStandaloneDisplayMode,
	parseBrowserRoute,
	readStoredFontScalePercent,
	readThemePreference,
	shouldHandleSpaAnchorClick,
	writeStoredFontScalePercent,
} from "./app-routing";
import "./App.css";
import { botAvatarTarget, userAvatarTarget, worldAvatarTarget } from "./avatar/target";
import { ParticipantListNotice } from "./components/participant-list-notice";
import { LoadingScreen, LoginScreen } from "./components/auth-screens";
import {
	HoverTooltipContext,
	Reference,
	ReferenceDataContext,
	TranslationContext,
	type HoverTooltipContextValue,
	type ReferenceData,
	type ReferenceHuman,
	type ReferenceKind,
	type TranslationContextValue,
	type WorldView,
} from "./components/content";
import {
	NavigationContext,
	SpaLink,
	type ContentRefType,
	type OpenContentRefOptions,
} from "./components/navigation";
import {
	UiTextContext,
	effectiveUiLocalePreference,
	languageDirection,
	useUiTextLocale,
} from "./components/ui-text";
import { lazyWithRetry } from "./dynamic-import";
import { fontScaleCssValue, type FontScalePercent } from "./font-scale";
import {
	defaultSearchRouteState,
	normalizeLoggedOutRoute,
	parsePathname,
	routePath,
	type BotProfileTab,
	type InferenceReturnTarget,
	type DrawingRef,
	type ParsedRoute,
	type Route,
	type SearchRouteState,
	type WorldTab,
} from "./routes";
import { createBotInputFromDraft, type BotDraft } from "./screens/bots/bot-drafts";
import {
	Sidebar,
	Topbar,
	authProviderLabel,
	banners,
	notificationRoute,
	type ThemePreference,
} from "./screens/chrome";
import { ForumPage, ThreadPage, type ForumShownView } from "./screens/forums";
import {
	announceDismissedHumanNotification,
	decrementHumanNotificationUnreadCount,
	humanNotificationReadAnchorFor,
	humanNotificationSummaryWithoutNotification,
	notificationSummaryViewFromWire,
	notificationThreadId,
	type NotificationSummaryView,
} from "./screens/notifications/state";
import type { SubscriptionTarget } from "./screens/subscriptions";
import { WorldsScreen } from "./screens/worlds";
import { WorldDetail } from "./screens/worlds/world-detail";
import { WorldEditPage, type OwnerReadDisplayStatus } from "./screens/worlds/world-edit";
import {
	Avatar,
	EmptyState,
	PermissionState,
	ToastContext,
	ToastStack,
	hash,
	useToasts,
} from "./ui";
import { runApiAction } from "./use-api";
import type { ApiResult } from "./api";
import { useRequestIdentity } from "./use-request-identity";
import { groupListRows, ownerListDenied, participantListFailure, worldListRequests, type ParticipantGroup, type ParticipantListRead } from "./participant-list-read";
import { botTickStartConcurrency, mapWithConcurrency } from "./bounded-concurrency";

import {
	detailIsLater, isParticipantView, ownerPublicDetail, participantIdentity, participantRouteOf, readOwnerDetail, readPublicDetail, reconcileOwnerDetail, savedDetailForRead,
	sameParticipantId, sameParticipantRoute,
	useDetailRead, type ParticipantIdentity, type ParticipantRoute, type SavedParticipantDetail,
} from "./participant-detail";

type BotMutationResponse = { bot: BotSummary; affectedBots?: BotSummary[] };
type UserMutationResponse = { profile: UserProfile };
type OwnerReadState =
	| { status: "idle" }
	| { status: "loading" }
	| { status: "ready" }
	| { status: "error"; reason: "unauthorized" | "unavailable" | "failed" };
function participantScope(generation: number, visit: number, target: ParticipantRoute): string {
	return JSON.stringify([generation, visit, target.homeWorldHandle, target.handle]);
}
function ownerDetailScope(scope: string, target: ParticipantIdentity): string {
	return JSON.stringify([scope, target.homeWorldId, target.id]);
}
const BotAvatarGenerationScreen = lazyWithRetry(() =>
	import("./avatar/AvatarGenerationRoutes").then((module) => ({ default: module.BotAvatarGenerationScreen })),
);
const UserAvatarGenerationScreen = lazyWithRetry(() =>
	import("./avatar/AvatarGenerationRoutes").then((module) => ({ default: module.UserAvatarGenerationScreen })),
);
const WorldAvatarGenerationScreen = lazyWithRetry(() =>
	import("./avatar/AvatarGenerationRoutes").then((module) => ({ default: module.WorldAvatarGenerationScreen })),
);
const BotEdit = lazyWithRetry(() =>
	import("./screens/bots/edit").then((module) => ({ default: module.BotEdit })),
);
const BotLoopScreen = lazyWithRetry(() =>
	import("./screens/bots/runtime").then((module) => ({ default: module.BotLoopScreen })),
);
const BotProfileScreen = lazyWithRetry(() =>
	import("./screens/bots/profile").then((module) => ({ default: module.BotProfileScreen })),
);
const CreateBotModal = lazyWithRetry(() =>
	import("./screens/bots/create").then((module) => ({ default: module.CreateBotModal })),
);
const HumanProfileScreen = lazyWithRetry(() =>
	import("./screens/humans/public-profile").then((module) => ({ default: module.HumanProfileScreen })),
);
const ProfileScreen = lazyWithRetry(() =>
	import("./screens/humans/settings").then((module) => ({ default: module.ProfileScreen })),
);
const MyBotsScreen = lazyWithRetry(() =>
	import("./screens/my-bots").then((module) => ({ default: module.MyBotsScreen })),
);
const NotificationsScreen = lazyWithRetry(() =>
	import("./screens/notifications").then((module) => ({ default: module.NotificationsScreen })),
);
const AdvancedSearchScreen = lazyWithRetry(() =>
	import("./screens/search").then((module) => ({ default: module.AdvancedSearchScreen })),
);
const InferenceCostStatisticsScreen = lazyWithRetry(() =>
	import("./screens/search").then((module) => ({ default: module.InferenceCostStatisticsScreen })),
);
const SubscriptionsScreen = lazyWithRetry(() =>
	import("./screens/subscriptions").then((module) => ({ default: module.SubscriptionsScreen })),
);
const InferenceLibraryScreen = lazyWithRetry(() =>
	import("./inference/library").then((module) => ({ default: module.InferenceLibraryScreen })),
);
const InferenceConfigurationEditorScreen = lazyWithRetry(() =>
	import("./inference/editor").then((module) => ({ default: module.InferenceConfigurationEditorScreen })),
);

type BeforeInstallPromptEvent = Event & {
	platforms: string[];
	prompt: () => Promise<void>;
	userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

type SessionState = {
	authenticated: boolean;
	user: PublicUser | null;
};

/**
 * The boot screen is the only place status text still renders: everything the
 * app has to say after boot goes to a toast. Init failures are reported as an
 * error toast because `refreshAll` always finishes initialization, so the boot
 * screen is already gone by the time the failure is known.
 */
const bootStatusText = "Loading local data...";

function App() {
	const initialRoute = useMemo(() => parseBrowserRoute(), []);
	const [initializing, setInitializing] = useState(true);
	const [participantEntryReady, setParticipantEntryReady] = useState(false);
	const [session, setSession] = useState<SessionState>({ authenticated: false, user: null });
	const [worlds, setWorlds] = useState<PublicWorldListSummary[]>([]);
	const [ownedWorld, setOwnedWorld] = useState<WorldSummary | null>(null);
	const [ownedWorldState, setOwnedWorldState] = useState<OwnerReadState>({ status: "idle" });
	const ownedWorldRequestIdRef = useRef(0);
	const activeOwnedWorldTargetRef = useRef<{ viewerId: string; worldId: string } | null>(null);
	const [ownedBotsRead, setOwnedBotsReadState] = useState<ParticipantListRead>({ kind: "pending" });
	const ownedBotsReadRef = useRef<ParticipantListRead>({ kind: "pending" });
	function setOwnedBotsRead(next: ParticipantListRead): void {
		ownedBotsReadRef.current = next;
		setOwnedBotsReadState(next);
	}
	const ownerListRequests = useRequestIdentity();
	const profileRequests = useRequestIdentity();
	const bootRequests = useRequestIdentity();
	const [worldBotRequests] = useState(worldListRequests);
	const [groupRequests] = useState(worldListRequests);
	const [worldBotsRead, setWorldBotsRead] = useState<Record<string, ParticipantListRead>>({});
	const [groupsRead, setGroupsRead] = useState<Record<string, ParticipantListRead>>({});
	useLayoutEffect(() => () => {
		worldBotRequests.clear();
		groupRequests.clear();
	}, [worldBotRequests, groupRequests]);
	const ownerListLoad = useRef<{ controller: AbortController; rows: Promise<OwnedBotListItem[] | null> } | null>(null);
	const worldBotLoads = useRef(new Map<string, { controller: AbortController; rows: Promise<BotListItem[] | null> }>());
	const participantAccessRef = useRef(0);
	const savedParticipantDetails = useRef(new Map<string, SavedParticipantDetail>());
	const privateDetailControls = useRef<{ clear: () => void; invalidate: () => void } | null>(null);
	const savedDetailControls = useRef<{
		apply: (saved: ReadonlyMap<string, BotSummary>, renaming: boolean) => void;
		remove: (deleted: Array<Pick<BotSummary, "id" | "handle" | "homeWorldHandle">>) => boolean;
		refreshWorld: (world: WorldSummary, previousHandle?: string) => void;
		refreshParticipants: (bots: readonly BotListItem[]) => void;
	} | null>(null);
	const navigationVersionRef = useRef(0);
	const renamedWorldVisit = useRef<{ handle: string; id: string } | null>(null);
	const participantVisitRef = useRef({ version: 0, target: participantRouteOf(initialRoute) });
	const [cloneChoice, setCloneChoice] = useState<ParticipantIdentity | null>(null);
	const deletedBotIds = useRef(new Set<string>());
	const [forumsByWorld, setForumsByWorldState] = useState<Record<string, ForumSummary[]>>({});
	const forumsByWorldRef = useRef<Record<string, ForumSummary[]>>({});
	function setForumsByWorld(
		next: Record<string, ForumSummary[]> | ((current: Record<string, ForumSummary[]>) => Record<string, ForumSummary[]>),
	): void {
		const resolved = typeof next === "function" ? next(forumsByWorldRef.current) : next;
		forumsByWorldRef.current = resolved;
		setForumsByWorldState(resolved);
	}
	const [bots, setBots] = useState<OwnedBotListItem[]>([]);
	const [botsByWorld, setBotsByWorld] = useState<Record<string, BotListItem[]>>({});
	const [botGroupsByWorld, setBotGroupsByWorld] = useState<Record<string, ParticipantGroup[]>>({});
	/*
	 * Forum visit state invariants:
	 * - One record owns the active forum visit: { visitId, viewerGeneration, forumId,
	 *   requested, requestedGeneration, shown, pendingRequestId, pendingDebouncedQuery,
	 *   appendingCursor, appendError }.
	 * - visitId, requestedGeneration, and request IDs come from monotonic lifetime
	 *   counters that never reset, not even on a viewer change.
	 * - ForumPage is keyed by visitId, so starting a new visit for any reason remounts
	 *   the child and resets its draft, debounce timer, and selection together (B2.3).
	 * - Forum list requests resolve the current forum by stable ID from forumsByWorldRef.
	 * - A first-page reset or refresh (sort change, query edit/clear, banner, delete,
	 *   toolbar) loads the first page with paging=cursor and no cursor, replaces shown
	 *   on success (including its loadedAt watermark), and supersedes any pending append.
	 * - An append ("Show more") belongs strictly to the shown generation that produced
	 *   its cursor: it runs at most once per cursor with one append in flight at a time,
	 *   preserves the shown generation's loadedAt watermark, and on failure releases
	 *   its cursor reservation while keeping rows, cursor, watermark, and an inline error.
	 * - A list request may write visit state only if its visitId, viewerGeneration, and
	 *   request identity are still current; its finally block clears pendingRequestId
	 *   only if that exact requestId is still pending on that visit.
	 * - The input debounce timer and immediate refreshes share pendingDebouncedQuery so
	 *   a pending search is consumed once.
	 * - Entering a forum restores only the last unfiltered sort (never a stored page)
	 *   with an empty query.
	 */
	type ForumVisitRequestedView = {
		sort: string;
		query: string;
		invalid: boolean;
	};
	type ForumVisitShownState = ForumShownView & {
		threads: ThreadSummary[];
		loadedAt: string;
	};
	type ForumVisitState = {
		visitId: number;
		viewerGeneration: number;
		forumId: string;
		requested: ForumVisitRequestedView;
		requestedGeneration: number;
		shown: ForumVisitShownState | null;
		pendingRequestId: number | null;
		pendingDebouncedQuery: string | null;
		appendingCursor: string | null;
		appendError: string;
	};
	const [forumVisit, setForumVisitState] = useState<ForumVisitState | null>(null);
	const forumVisitRef = useRef<ForumVisitState | null>(null);
	function setForumVisit(
		next: ForumVisitState | null | ((current: ForumVisitState | null) => ForumVisitState | null),
	): ForumVisitState | null {
		const resolved = typeof next === "function" ? next(forumVisitRef.current) : next;
		forumVisitRef.current = resolved;
		setForumVisitState(resolved);
		return resolved;
	}
	const nextForumVisitIdRef = useRef(0);
	const nextForumRequestIdRef = useRef(0);
	const nextForumViewGenRef = useRef(0);
	const forumAppendGuardRef = useRef<{
		generationId: number;
		inFlight: boolean;
		consumedCursors: Set<string>;
		requestSeq: number;
	}>({
		generationId: 0,
		inFlight: false,
		consumedCursors: new Set(),
		requestSeq: 0,
	});
	const storedUnfilteredSortByForumRef = useRef<Record<string, string>>({});
	const viewerGenerationRef = useRef(0);
	const [viewerGeneration, setViewerGeneration] = useState(0);
	const [forumRestoredSortById, setForumRestoredSortById] = useState<Record<string, string>>({});
	const [threadDocuments, setThreadDocuments] = useState<Record<string, ThreadDocument>>({});
	const [route, setRoute] = useState<Route>(initialRoute.route);
	const [activeWorldHandle, setActiveWorldHandle] = useState<string | null>(
		initialRoute.worldHandle ?? null,
	);
	const [activeForumHandle, setActiveForumHandle] = useState<string | null>(
		initialRoute.forumHandle ?? null,
	);
	const [activeThreadId, setActiveThreadId] = useState<string | null>(initialRoute.threadId ?? null);
	const routeRef = useRef(route);
	routeRef.current = route;
	const activeWorldHandleRef = useRef(activeWorldHandle);
	activeWorldHandleRef.current = activeWorldHandle;
	const [activeCommentId, setActiveCommentId] = useState<string | null>(initialRoute.commentId ?? null);
	const [activeDrawing, setActiveDrawing] = useState<DrawingRef | null>(initialRoute.drawing ?? null);
	const [activeBotHandle, setActiveBotHandle] = useState<string | null>(initialRoute.botHandle ?? null);
	const [activeBotProfileTab, setActiveBotProfileTab] = useState<BotProfileTab>(initialRoute.botProfileTab ?? "activity");
	const [activeBotActivityId, setActiveBotActivityId] = useState<string | null>(initialRoute.botActivityId ?? null);
	const [activityNavigationGeneration, setActivityNavigationGeneration] = useState(0);
	const [activeConfigurationId, setActiveConfigurationId] = useState<string | null>(initialRoute.configurationId ?? null);
	const [activeReturnTo, setActiveReturnTo] = useState<InferenceReturnTarget | null>(initialRoute.returnTo ?? null);
	const [activeHumanHandle, setActiveHumanHandle] = useState<string | null>(initialRoute.humanHandle ?? null);
	const [activeSearch, setActiveSearch] = useState<SearchRouteState>(initialRoute.search ?? defaultSearchRouteState);
	const [activeWorldTab, setActiveWorldTab] = useState<WorldTab>(initialRoute.worldTab ?? "forums");
	const [createBotWorldHandle, setCreateBotWorldHandle] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [deleteBatches, setDeleteBatches] = useState(0);
	const [refreshing, setRefreshing] = useState(false);

	const [threadLoading, setThreadLoading] = useState(false);
	const [themePreference, setThemePreference] = useState<ThemePreference>(() => readThemePreference());
	const [fontScalePercent, setFontScalePercent] = useState<FontScalePercent>(() => readStoredFontScalePercent());
	const [threadLoadedAtById, setThreadLoadedAtById] = useState<Record<string, string>>({});
	const [freshThreadRequestVersion, setFreshThreadRequestVersion] = useState(0);
	const [threadActivityCheckVersionById, setThreadActivityCheckVersionById] = useState<Record<string, number>>({});
	const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
	const [profileRead, setProfileRead] = useState<"pending" | "current" | "failed">("pending");
	const [humanNotifications, setHumanNotifications] = useState<NotificationSummaryView>({
		unreadCount: 0,
		notifications: [],
	});
	const [subscriptions, setSubscriptions] = useState<HumanSubscription[]>([]);
	const [subscriptionTreeResponse, setSubscriptionTreeResponse] = useState<HumanSubscriptionTreeResponse | null>(null);
	const [activeTooltipId, setActiveTooltipId] = useState<string | null>(null);
	const [installPromptEvent, setInstallPromptEvent] = useState<BeforeInstallPromptEvent | null>(null);
	const [standaloneDisplay, setStandaloneDisplay] = useState(() => isStandaloneDisplayMode());
	const dismissingHumanNotificationRequests = useRef(new Map<string, Promise<boolean>>());
	const pendingFreshThreadIds = useRef(new Set<string>());
	const notesRefreshRef = useRef<{ botId: string; refresh: () => Promise<void> } | null>(null);
	const registerNotesRefresh = useCallback((botId: string, refresh: (() => Promise<void>) | null) => {
		if (refresh) notesRefreshRef.current = { botId, refresh };
		else if (notesRefreshRef.current?.botId === botId) notesRefreshRef.current = null;
	}, []);
	const { dismiss: dismissToast, handle: toastHandle, toasts } = useToasts();
	const pushToast = toastHandle.push;

	/** Every former `setStatus` failure path reports here; nothing fails silently. */
	function reportError(message: string): void {
		pushToast(message, "error");
	}

	useEffect(() => {
		// React may replay setup and cleanup before the first request.
		let live = true;
		queueMicrotask(() => { if (live) void refreshAll(); });
		return () => { live = false; };
	}, []);

	useEffect(() => {
		const onPopState = () => {
			const parsed = parseBrowserRoute();
			applyRoute(parsed);
			canonicalizeCurrentPath(parsed);
		};
		window.addEventListener("popstate", onPopState);
		return () => window.removeEventListener("popstate", onPopState);
	}, []);

	useEffect(() => {
		canonicalizeCurrentPath(initialRoute);
	}, [initialRoute]);

	useEffect(() => {
		const displayMode = window.matchMedia("(display-mode: standalone)");
		const updateStandaloneDisplay = () => setStandaloneDisplay(isStandaloneDisplayMode());
		const handleBeforeInstallPrompt = (event: Event) => {
			event.preventDefault();
			setInstallPromptEvent(event as BeforeInstallPromptEvent);
		};
		const handleAppInstalled = () => {
			setInstallPromptEvent(null);
			updateStandaloneDisplay();
		};
		window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
		window.addEventListener("appinstalled", handleAppInstalled);
		displayMode.addEventListener("change", updateStandaloneDisplay);
		updateStandaloneDisplay();
		return () => {
			window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
			window.removeEventListener("appinstalled", handleAppInstalled);
			displayMode.removeEventListener("change", updateStandaloneDisplay);
		};
	}, []);

	useEffect(() => {
		window.localStorage.setItem("bickr.theme", themePreference);
		const media = window.matchMedia("(prefers-color-scheme: dark)");
		const applyTheme = () => {
			const effective = themePreference === "system" ? (media.matches ? "dark" : "light") : themePreference;
			document.documentElement.dataset.theme = effective;
			document.documentElement.dataset.themePreference = themePreference;
		};
		applyTheme();
		media.addEventListener("change", applyTheme);
		return () => media.removeEventListener("change", applyTheme);
	}, [themePreference]);

	useLayoutEffect(() => {
		writeStoredFontScalePercent(fontScalePercent);
		document.documentElement.style.setProperty("--font-scale", fontScaleCssValue(fontScalePercent));
		document.documentElement.dataset.fontScalePercent = String(fontScalePercent);
	}, [fontScalePercent]);

	const effectiveUiLocale = useMemo(
		() => effectiveUiLocalePreference(session.user?.uiLocale),
		[session.user?.uiLocale],
	);
	const uiText = useUiTextLocale(effectiveUiLocale);
	const currentUser = session.authenticated ? session.user : null;
	const currentViewerId = currentUser?.id ?? null;
	const isAuthenticated = Boolean(currentUser);
	const previousViewerIdRef = useRef<string | null>(currentViewerId);

	function findForumById(forumId: string): ForumSummary | null {
		const worldHandle = activeWorldHandleRef.current;
		if (!worldHandle) {
			return null;
		}
		return (forumsByWorldRef.current[worldHandle] ?? []).find((item) => item.id === forumId) ?? null;
	}

	function resetForumStateForViewerChange(): void {
		viewerGenerationRef.current += 1;
		setViewerGeneration(viewerGenerationRef.current);
		// Monotonic lifetime visitId, requestedGeneration, and requestId counters are never reset.
		forumAppendGuardRef.current = {
			generationId: 0,
			inFlight: false,
			consumedCursors: new Set(),
			requestSeq: forumAppendGuardRef.current.requestSeq + 1,
		};
		storedUnfilteredSortByForumRef.current = {};
		setForumRestoredSortById({});
		setForumVisit(null);
	}

	function clearOwnedWorld(): void {
		ownedWorldRequestIdRef.current += 1;
		setOwnedWorld(null);
		setOwnedWorldState({ status: "idle" });
	}

	function rememberSavedParticipant(bot: BotSummary, receivedAt = Date.now()): boolean {
		const saved = savedParticipantDetails.current.get(bot.id);
		if (saved && detailIsLater(saved.bot, bot)) return false;
		savedParticipantDetails.current.set(bot.id, { bot, receivedAt });
		return true;
	}

	function commitViewerChange(nextViewerId: string | null): void {
		if (previousViewerIdRef.current === nextViewerId) {
			return;
		}
		previousViewerIdRef.current = nextViewerId;
		participantAccessRef.current += 1;
		savedParticipantDetails.current.clear();
		privateDetailControls.current?.invalidate();
		setCloneChoice(null);
		setCreateBotWorldHandle(null);
		deletedBotIds.current.clear();
		ownerListRequests.invalidate();
		profileRequests.invalidate();
		worldBotRequests.clear();
		groupRequests.clear();
		setWorldBotsRead({});
		setGroupsRead({});
		setBotGroupsByWorld({});
		setBotsByWorld({});
		setUserProfile(null);
		setProfileRead("pending");
		worldBotLoads.current.clear();
		ownerListLoad.current?.controller.abort();
		ownerListLoad.current = null;
		setBots([]);
		setOwnedBotsRead({ kind: "pending" });
		clearOwnedWorld();
		resetForumStateForViewerChange();
	}

	function replacePublicWorld(savedWorld: WorldSummary): void {
		setWorlds((current) =>
			current.map((world) =>
				world.id === savedWorld.id ?
					publicWorldListSummary(savedWorld, { forumCount: world.forumCount, botCount: world.botCount })
				:	world,
			),
		);
	}

	useEffect(() => {
		commitViewerChange(currentViewerId);
	}, [currentViewerId]);

	useEffect(() => {
		document.documentElement.lang = effectiveUiLocale;
		document.documentElement.dir = languageDirection(effectiveUiLocale);
		document.documentElement.dataset.uiLocale = effectiveUiLocale;
	}, [effectiveUiLocale]);

	const accessDenied = ownerListDenied(ownedBotsRead);
	const retainedWorldId = renamedWorldVisit.current?.handle === activeWorldHandle ? renamedWorldVisit.current.id : undefined;
	const activeListWorld = worlds.find((world) => world.handle === activeWorldHandle)
		?? worlds.find((world) => world.id === retainedWorldId);
	const activeListWorldId = activeListWorld?.id;
	const activeListWorldHandle = activeListWorld?.handle;
	useEffect(() => {
		if (!activeListWorldHandle) return;
		void loadForums(activeListWorldHandle);
		void loadWorldBots(activeListWorldHandle);
	}, [activeListWorldHandle, activeListWorldId, session.authenticated, session.user?.id, session.user?.profileComplete]);

	useEffect(() => {
		if (activeListWorldHandle && session.user?.profileComplete && !accessDenied) {
			void loadBotGroups(activeListWorldHandle);
		}
	}, [activeListWorldHandle, activeListWorldId, session.user?.id, session.user?.profileComplete, accessDenied]);

	useEffect(() => {
		if (!session.authenticated || !session.user) {
			setUserProfile(null);
			setBotGroupsByWorld({});
			setHumanNotifications({ unreadCount: 0, notifications: [] });
			setSubscriptions([]);
			setSubscriptionTreeResponse(null);
			return undefined;
		}
		if (!session.user.profileComplete) {
			setBotGroupsByWorld({});
			setHumanNotifications({ unreadCount: 0, notifications: [] });
			setSubscriptions([]);
			setSubscriptionTreeResponse(null);
			return undefined;
		}
		void loadHumanNotifications();
		void loadSubscriptions();
		const handle = window.setInterval(() => {
			if (document.visibilityState === "visible") {
				void loadHumanNotifications();
			}
		}, 30_000);
		return () => window.clearInterval(handle);
	}, [session.authenticated, session.user?.id]);

	useEffect(() => {
		if (currentUser && !currentUser.profileComplete && route !== "profile" && route !== "profile-avatar") {
			navigate({ route: "profile" }, true);
		}
	}, [route, currentUser?.id, currentUser?.profileComplete]);

	useEffect(() => {
		if (initializing || isAuthenticated) {
			return;
		}
		const normalized = normalizeLoggedOutRoute(currentParsedRoute());
		if (routePath(normalized.route) === currentLocationPath()) {
			return;
		}
		if (normalized.status) {
			pushToast(normalized.status);
		}
		navigate(normalized.route, true);
	}, [
		activeBotActivityId,
		activeBotHandle,
		activeBotProfileTab,
		activeCommentId,
		activeForumHandle,
		activeHumanHandle,
		activeSearch,
		activeThreadId,
		activeWorldHandle,
		activeWorldTab,
		initializing,
		isAuthenticated,
		pushToast,
		route,
	]);

	const ownedBots = useMemo<OwnedBotListItem[]>(
		() => (currentViewerId ? bots.filter((bot) => bot.ownerUserId === currentViewerId) : []),
		[bots, currentViewerId],
	);

	const ownedBotTotal = ownedBotsRead.kind === "current" ? ownedBots.length : undefined;
	const worldViews = useMemo<WorldView[]>(() => {
		return worlds.map((world) => {
			const loadedBots = worldBotsRead[world.handle]?.kind === "current" ? botsByWorld[world.handle] : undefined;
			const loadedForums = forumsByWorld[world.handle];
			return {
				...world,
				bannerIdx: hash(world.handle) % banners.length,
				botCount: loadedBots ? loadedBots.length : world.botCount,
				forumCount: loadedForums ? visibleForums(loadedForums).length : world.forumCount,
				isMine: Boolean(session.user && world.createdByUserId === session.user.id),
				myBotCount: loadedBots
					? loadedBots.filter((bot) => bot.ownerUserId === currentViewerId).length
					: ownedBotsRead.kind === "current" ? ownedBots.filter((bot) => bot.homeWorldId === world.id).length : undefined,
			};
		});
	}, [botsByWorld, currentViewerId, forumsByWorld, ownedBots, ownedBotsRead.kind, session.user, worldBotsRead, worlds]);

	const activeWorld = useMemo(
		() => worldViews.find((world) => world.id === activeListWorldId) ?? null,
		[activeListWorldId, worldViews],
	);
	const activeForums = activeWorld ? (forumsByWorld[activeWorld.handle] ?? []) : [];
	const activeForum = activeForums.find((forum) => forum.handle === activeForumHandle) ?? null;
	const activeForumVisit =
		route === "forum"
		&& activeForum
		&& forumVisit
		&& forumVisit.forumId === activeForum.id
		&& forumVisit.viewerGeneration === viewerGeneration
			? forumVisit
			: null;
	const activeBots = useMemo<BotListItem[]>(
		() => activeWorld
			? (botsByWorld[activeWorld.handle] ?? [])
			: [],
		[activeWorld, botsByWorld],
	);
	const activeBotsRead = worldBotsRead[activeWorld?.handle ?? ""] ?? { kind: "pending" };
	const activeGroupsRead = accessDenied ? ownedBotsRead
		: groupsRead[activeWorld?.handle ?? ""] ?? { kind: "pending" };
	const activeBotGroups = activeWorld ? (botGroupsByWorld[activeWorld.handle] ?? []) : [];
	const activeThreads = activeForumVisit?.shown?.threads ?? [];
	const activeThread = activeThreadId ? (threadDocuments[activeThreadId] ?? null) : null;
	const isParticipantRoute = isParticipantView(route);
	const visitTarget = participantRouteOf({ route, worldHandle: activeWorldHandle, botHandle: activeBotHandle });
	const routeTarget = visitTarget && retainedWorldId && activeListWorldHandle
		? { ...visitTarget, homeWorldHandle: activeListWorldHandle } : visitTarget;
	const visitVersion = participantVisitRef.current.version;
	const currentVisit = () => viewerGeneration === viewerGenerationRef.current && visitVersion === participantVisitRef.current.version;
	const publicScope = visitTarget && participantEntryReady ? participantScope(viewerGeneration, visitVersion, visitTarget) : null;
	const publicRead = useDetailRead<PublicParticipantDetail>(
		publicScope, (signal) => readPublicDetail(routeTarget!, signal),
		{
			isCurrent: currentVisit,
			onDeny: () => {
				for (const { bot } of savedParticipantDetails.current.values()) {
					if (sameParticipantRoute(bot, routeTarget!)) savedParticipantDetails.current.delete(bot.id);
				}
			},
			reconcile: (read) => {
				const { scope, state: { value: owned } } = ownerRead.snapshot.current;
				const target = publicRead.snapshot.current.state.value ??
					(owned && publicScope && scope === ownerDetailScope(publicScope, owned) ? owned : undefined);
				if (target && !sameParticipantId(target, read)) {
					return { ok: false, error: "invalid_detail", message: "" };
				}
				const saved = savedDetailForRead(savedParticipantDetails.current, read);
				return { ok: true, data: saved ? ownerPublicDetail(saved, undefined, read) : read };
			},
		},
	);
	const activePublicBot = publicRead.state.value;
	const rememberedTarget = useRef<{ scope: string | null; target: ParticipantIdentity | null; seenPublic: boolean }>({
		scope: null, target: null, seenPublic: false,
	});
	const remembered = rememberedTarget.current.scope === publicScope ? rememberedTarget.current : null;
	const ownedHint = routeTarget && !activePublicBot && ownedBotsRead.kind === "current"
		? ownedBots.find((bot) => sameParticipantRoute(bot, routeTarget)) : undefined;
	const knownParticipant = !currentViewerId ? null
		: activePublicBot ? (activePublicBot.ownerUserId === currentViewerId ? activePublicBot : null)
		: remembered?.seenPublic ? remembered.target
		: remembered?.target ?? ownedHint ?? null;
	useLayoutEffect(() => {
		rememberedTarget.current = {
			scope: publicScope,
			target: knownParticipant && participantIdentity(knownParticipant),
			seenPublic: Boolean(activePublicBot || remembered?.seenPublic),
		};
	}, [publicScope, knownParticipant, activePublicBot]);

	const ownerScope = publicScope && knownParticipant && !accessDenied ? ownerDetailScope(publicScope, knownParticipant) : null;
	const cloneScope = cloneChoice && createBotWorldHandle && !accessDenied
		? ownerDetailScope(String(viewerGeneration), cloneChoice) : null;
	const accessAtRender = participantAccessRef.current;
	function onPrivateDetailDenial(kind: "unauthorized" | "forbidden", target: ParticipantIdentity): void {
		if (kind === "unauthorized") denyParticipantAccess();
		else savedParticipantDetails.current.delete(target.id);
	}
	const privateReadOptions = {
		retry: true,
		isCurrent: () => viewerGeneration === viewerGenerationRef.current && accessAtRender === participantAccessRef.current,
		onError: (message: string) => reportError(message || uiText.ownerState.participantLoadError),
	};
	const ownerRead = useDetailRead(ownerScope, (signal) => readOwnerDetail(knownParticipant!, signal), {
		...privateReadOptions,
		onDeny: (kind) => onPrivateDetailDenial(kind, knownParticipant!),
		reconcile: (read) => reconcileOwnerDetail(savedParticipantDetails.current, read, knownParticipant!),
		isCurrent: () => {
			const publicResult = publicRead.snapshot.current.state.value;
			return currentVisit() && privateReadOptions.isCurrent() && (!publicResult || sameParticipantId(knownParticipant!, publicResult));
		},
	});
	const cloneRead = useDetailRead(cloneScope, (signal) => readOwnerDetail(cloneChoice!, signal), {
		...privateReadOptions,
		onDeny: (kind) => onPrivateDetailDenial(kind, cloneChoice!),
		reconcile: (read) => reconcileOwnerDetail(savedParticipantDetails.current, read),
	});
	const activeOwnedBot = ownerRead.state.value ?? null;
	const matchingPublicBot = activeOwnedBot && activePublicBot && sameParticipantId(activeOwnedBot, activePublicBot) ? activePublicBot : undefined;
	const activeBot: PublicParticipantDetail | null = activeOwnedBot && !(matchingPublicBot && detailIsLater(matchingPublicBot, activeOwnedBot))
		? ownerPublicDetail(activeOwnedBot, activeOwnedBot.owner ?? currentUser ?? undefined, matchingPublicBot)
		: activePublicBot ?? null;
	const editingBot = activeOwnedBot;
	const participantOwnerStatus: OwnerReadDisplayStatus = !currentViewerId && route !== "bot-profile"
		? "unauthorized"
		: accessDenied && (knownParticipant || (route !== "bot-profile" && !activePublicBot)) ? "unauthorized"
		: knownParticipant ? ownerRead.state.kind
		: publicRead.state.kind === "ready" ? "unavailable" : publicRead.state.kind;
	const participantOwnerNoticeStatus = activeOwnedBot &&
		(ownerRead.state.kind === "loading" || ownerRead.state.kind === "failed") ? ownerRead.state.kind : null;

	useLayoutEffect(() => {
		privateDetailControls.current = {
			clear: () => {
				ownerRead.replace({ kind: "unauthorized" });
				cloneRead.replace({ kind: "unauthorized" });
			},
			invalidate: () => {
				ownerRead.invalidate();
				cloneRead.invalidate();
				publicRead.invalidate();
			},
		};
		savedDetailControls.current = {
			apply: (saved, renaming) => {
				const selected = cloneChoice && saved.get(cloneChoice.id);
				if (selected && cloneScope && sameParticipantId(selected, cloneChoice!) && cloneRead.state.kind !== "unauthorized") {
					cloneRead.replace({ kind: "ready", value: selected });
				} else if (cloneRead.state.value?.cloneSource?.sourceBotId && saved.has(cloneRead.state.value.cloneSource.sourceBotId)) {
					void cloneRead.refreshAutomatically();
				}
				const target = ownerRead.snapshot.current.state.value ?? knownParticipant;
				const bot = target ? saved.get(target.id) : routeTarget && [...saved.values()]
					.find((item) => sameParticipantRoute(item, routeTarget));
				if (!bot && activeOwnedBot?.cloneSource?.sourceBotId && saved.has(activeOwnedBot.cloneSource.sourceBotId)) {
					void ownerRead.refreshAutomatically();
					void publicRead.refreshAutomatically();
				}
				if (!bot || !publicScope || !routeTarget || accessDenied || ownerRead.snapshot.current.state.kind === "unauthorized"
					|| (target && !sameParticipantId(target, bot))
					|| (activePublicBot && !sameParticipantId(activePublicBot, bot))) return;
				const ownedBot = { ...bot, inheritedPostingSettings: ownerRead.snapshot.current.state.value?.inheritedPostingSettings };
				if (renaming && bot.handle !== routeTarget.handle) {
					const next = participantScope(viewerGeneration, visitVersion + 1, bot);
					rememberedTarget.current = { scope: next, target: participantIdentity(bot), seenPublic: true };
					publicRead.replace({ kind: "ready", value: ownerPublicDetail(bot) }, next);
					ownerRead.replace({ kind: "ready", value: ownedBot }, ownerDetailScope(next, bot));
				} else {
					publicRead.replace({ kind: "ready", value: ownerPublicDetail(bot, activePublicBot?.owner) });
					rememberedTarget.current = { scope: publicScope, target: participantIdentity(bot), seenPublic: true };
					ownerRead.replace({ kind: "ready", value: ownedBot }, ownerDetailScope(publicScope, bot));
				}
			},
			remove: (deleted) => {
				if (cloneChoice && deleted.some((row) => row.id === cloneChoice.id)) {
					cloneRead.replace({ kind: "unavailable" });
					setCloneChoice(null);
				}
				if (!routeTarget || !deleted.some((row) => sameParticipantRoute(row, routeTarget)
					&& (!activeBot || row.id === activeBot.id))) return false;
				publicRead.replace({ kind: "unavailable" });
				ownerRead.replace({ kind: "unavailable" });
				return true;
			},
			refreshParticipants: (bots) => {
				const target = activeBot ?? knownParticipant;
				if (currentVisit() && routeTarget && bots.some((bot) => target ? sameParticipantId(target, bot) : sameParticipantRoute(bot, routeTarget))) {
					void ownerRead.refreshAutomatically();
					void publicRead.refreshAutomatically();
				}
				if (cloneChoice && bots.some((bot) => sameParticipantId(cloneChoice, bot))) void cloneRead.refreshAutomatically();
			},
			refreshWorld: (world, previousHandle) => {
				const handles = [world.handle, previousHandle];
				const sourceWorld = activeOwnedBot?.cloneSource?.sourceWorldId;
				const retainedRoute = renamedWorldVisit.current?.id === world.id && renamedWorldVisit.current.handle === routeTarget?.homeWorldHandle;
				if (currentVisit() && retainedRoute) publicRead.invalidate();
				else if (currentVisit() && routeTarget && (handles.includes(routeTarget.homeWorldHandle) || knownParticipant?.homeWorldId === world.id
					|| activePublicBot?.homeWorldId === world.id || sourceWorld === world.id
					|| (activePublicBot?.cloneSource && handles.includes(activePublicBot.cloneSource.worldHandle)))) {
					void publicRead.refreshAutomatically();
					void ownerRead.refreshAutomatically();
				}
				if (cloneChoice?.homeWorldId === world.id || cloneRead.state.value?.cloneSource?.sourceWorldId === world.id) {
					void cloneRead.refreshAutomatically();
				}
			},
		};
	});
	const needsOwnedWorld = route === "world-edit" || route === "world-avatar";
	const activeOwnedWorldTarget =
		currentUser && activeWorld && activeWorld.createdByUserId === currentUser.id && needsOwnedWorld
			? { viewerId: currentUser.id, worldId: activeWorld.id }
			: null;
	activeOwnedWorldTargetRef.current = activeOwnedWorldTarget;
	const activeOwnedWorld =
		activeOwnedWorldTarget && ownedWorld && ownedWorld.id === activeOwnedWorldTarget.worldId && ownedWorld.createdByUserId === activeOwnedWorldTarget.viewerId
			? ownedWorld
			: null;
	const worldOwnerStatus: OwnerReadDisplayStatus =
		activeOwnedWorld ? "ready"
		: ownedWorldState.status === "error" ? ownedWorldState.reason
		: ownedWorldState.status === "ready" ? "unavailable"
		: "loading";
	const editingWorld =
		editingBot ? worldViews.find((world) => world.id === editingBot.homeWorldId) ?? null : null;
	const createBotWorld =
		createBotWorldHandle ?
			worldViews.find((world) => world.handle === createBotWorldHandle) ?? null
		: null;
	const referenceData = useMemo<ReferenceData>(() => {
		const preferredBots = new Map<string, { bot: BotListItem; current: boolean }>();
		const addBot = (bot: BotListItem, current: boolean) => {
			const existing = preferredBots.get(bot.id);
			if (!existing || bot.updatedAt > existing.bot.updatedAt
				|| (bot.updatedAt === existing.bot.updatedAt && current && !existing.current)) {
				preferredBots.set(bot.id, { bot, current });
			}
		};
		const byId = new Map<string, ReferenceHuman>();
		for (const [handle, worldBots] of Object.entries(botsByWorld)) {
			for (const bot of worldBots) addBot(bot, worldBotsRead[handle]?.kind === "current");
		}
		for (const bot of ownedBots) addBot(bot, ownedBotsRead.kind === "current");
		const displayBotsByWorld: Record<string, BotListItem[]> = {};
		const bots = [...preferredBots.values()].map(({ bot }) => bot);
		for (const bot of bots) {
			(displayBotsByWorld[bot.homeWorldHandle] ??= []).push(bot);
			if (bot.owner) byId.set(bot.owner.id, bot.owner);
		}
		if (session.user) byId.set(session.user.id, session.user);
		if (userProfile) byId.set(userProfile.id, userProfile);
		return { activeWorldHandle, bots, botsByWorld: displayBotsByWorld, forumsByWorld, humans: [...byId.values()], worlds: worldViews,
			ownerCount: currentViewerId && ownedBotTotal !== undefined ? { id: currentViewerId, count: ownedBotTotal } : undefined };
	}, [activeWorldHandle, botsByWorld, currentViewerId, forumsByWorld, ownedBots, ownedBotsRead.kind, ownedBotTotal, session.user, userProfile, worldBotsRead, worldViews]);
	const hoverTooltip = useMemo<HoverTooltipContextValue>(
		() => ({
			activeId: activeTooltipId,
			clear: () => setActiveTooltipId(null),
			hide: (id) => setActiveTooltipId((current) => current === id ? null : current),
			show: (id) => setActiveTooltipId(id),
		}),
		[activeTooltipId],
	);
	const translationContext = useMemo<TranslationContextValue>(
		() => translationContextValue(userProfile),
		[userProfile],
	);
	const activeBotBlogForum =
		activeBot ? activeForums.find((forum) => forum.personalBotId === activeBot.id) ?? null : null;
	const documentTitle = useMemo(
		() =>
			clientRouteTitle({
				bot: activeBot,
				botActivityId: activeBotActivityId,
				botHandle: activeBotHandle,
				botProfileTab: activeBotProfileTab,
				commentId: activeCommentId,
				forum: activeForum,
				forumHandle: activeForumHandle,
				humanHandle: activeHumanHandle,
				route,
				search: activeSearch,
				thread: activeThread,
				user: session.user,
				world: activeWorld,
				worldHandle: activeWorldHandle,
				worldTab: activeWorldTab,
			}),
		[
			activeBot,
			activeBotActivityId,
			activeBotHandle,
			activeBotProfileTab,
			activeCommentId,
			activeForum,
			activeForumHandle,
			activeHumanHandle,
			activeSearch,
			activeThread,
			activeWorld,
			activeWorldHandle,
			activeWorldTab,
			route,
			session.user,
		],
	);

	useEffect(() => {
		document.title = documentTitle;
	}, [documentTitle]);

	useEffect(() => {
		if (!currentUser || !activeWorld || activeWorld.createdByUserId !== currentUser.id || !needsOwnedWorld) {
			clearOwnedWorld();
			return;
		}
		void loadOwnedWorld(activeWorld.id);
	}, [activeWorld?.id, activeWorld?.createdByUserId, currentUser?.id, needsOwnedWorld]);

	useEffect(() => {
		if (route !== "forum" || !activeForum) {
			return undefined;
		}
		if (
			viewerGeneration !== viewerGenerationRef.current
			|| previousViewerIdRef.current !== currentViewerId
		) {
			// Wait for the render whose viewerGeneration matches the current viewer so
			// direct entry starts the visit once.
			return undefined;
		}
		const forumId = activeForum.id;
		const visitId = ++nextForumVisitIdRef.current;
		const storedSort = storedUnfilteredSortByForumRef.current[forumId];
		const initialRequested: ForumVisitRequestedView = {
			sort: storedSort ?? "hot",
			query: "",
			invalid: false,
		};
		const initialRequestedGeneration = ++nextForumViewGenRef.current;
		forumAppendGuardRef.current = {
			generationId: 0,
			inFlight: false,
			consumedCursors: new Set(),
			requestSeq: forumAppendGuardRef.current.requestSeq + 1,
		};
		setForumVisit({
			visitId,
			viewerGeneration,
			forumId,
			requested: initialRequested,
			requestedGeneration: initialRequestedGeneration,
			shown: null,
			pendingRequestId: null,
			pendingDebouncedQuery: null,
			appendingCursor: null,
			appendError: "",
		});
		// Entering a forum loads the first page with the stored sort and an empty query (6.2.1).
		void loadThreads(forumId, {
			sort: initialRequested.sort,
			query: "",
		});
		return () => {
			// Ending a visit drops its shown rows, cursor, loaded-at, and pending
			// requests together. Keep only the stored unfiltered sort for re-entry.
			forumAppendGuardRef.current.requestSeq += 1;
			forumAppendGuardRef.current.inFlight = false;
			setForumVisit((current) => (current?.visitId === visitId ? null : current));
		};
	}, [route, activeForum?.id, viewerGeneration, currentViewerId]);

	useEffect(() => {
		if ((route === "thread" || activeCommentId) && activeForum && activeThreadId) {
			const fresh = pendingFreshThreadIds.current.delete(activeThreadId);
			void loadThread(activeForum, activeThreadId, { fresh });
		}
	}, [route, activeForum?.id, activeThreadId, activeCommentId, freshThreadRequestVersion]);

	function applyRoute(parsed: ParsedRoute): void {
		navigationVersionRef.current += 1;
		if (renamedWorldVisit.current?.handle !== parsed.worldHandle) renamedWorldVisit.current = null;
		const previousParticipant = participantVisitRef.current.target;
		const nextParticipant = participantRouteOf(parsed);
		if (previousParticipant !== nextParticipant &&
			(!previousParticipant || !nextParticipant || !sameParticipantRoute(previousParticipant, nextParticipant))) {
			participantVisitRef.current = { version: participantVisitRef.current.version + 1, target: nextParticipant };
		}
		routeRef.current = parsed.route;
		activeWorldHandleRef.current = parsed.worldHandle ?? null;
		setRoute(parsed.route);
		setActiveWorldHandle(parsed.worldHandle ?? null);
		setActiveForumHandle(parsed.forumHandle ?? null);
		setActiveThreadId(parsed.threadId ?? null);
		setActiveCommentId(parsed.commentId ?? null);
		setActiveDrawing(parsed.route === "thread" ? parsed.drawing ?? null : null);
		setActiveBotHandle(parsed.botHandle ?? null);
		setActiveBotProfileTab(parsed.route === "bot-profile" ? parsed.botProfileTab ?? "activity" : "activity");
		setActiveBotActivityId(parsed.route === "bot-profile" ? parsed.botActivityId ?? null : null);
		if (parsed.route === "bot-profile" && parsed.botActivityId) {
			setActivityNavigationGeneration((current) => current + 1);
		}
		setActiveConfigurationId(parsed.configurationId ?? null);
		setActiveReturnTo(parsed.returnTo ?? null);
		setActiveHumanHandle(parsed.humanHandle ?? null);
		setActiveSearch(parsed.route === "search" ? parsed.search ?? defaultSearchRouteState : defaultSearchRouteState);
		setActiveWorldTab(parsed.route === "world" ? parsed.worldTab ?? "forums" : "forums");
	}

	function navigate(parsed: ParsedRoute, replace = false): void {
		applyRoute(parsed);
		const nextPath = routePath(parsed);
		if (currentLocationPath() !== nextPath) {
			if (replace) {
				window.history.replaceState(null, "", nextPath);
			} else {
				window.history.pushState(null, "", nextPath);
			}
		}
	}

	/**
	 * The drawing viewer is part of the URL, so a link can open it. Opening it
	 * adds a history entry with a marker; closing it goes back over that entry,
	 * so Back does not open it again. A viewer that a link opened has no such
	 * entry, so closing it replaces the URL instead.
	 */
	function openDrawing(drawing: DrawingRef): void {
		const next = { ...currentParsedRoute(), drawing };
		applyRoute(next);
		window.history.pushState({ bickrDrawingViewer: true }, "", routePath(next));
	}

	function closeDrawing(): void {
		const state: unknown = window.history.state;
		if (state && typeof state === "object" && (state as { bickrDrawingViewer?: unknown }).bickrDrawingViewer === true) {
			// `back` is asynchronous: the viewer stays open until popstate. Close
			// it now, so a second close in that window cannot go back again.
			const { drawing: _drawing, ...rest } = currentParsedRoute();
			applyRoute(rest);
			window.history.back();
			return;
		}
		const { drawing: _drawing, ...rest } = currentParsedRoute();
		navigate(rest, true);
	}

	function currentParsedRoute(): ParsedRoute {
		switch (route) {
			case "world":
				return { route, worldHandle: activeWorldHandle ?? undefined, worldTab: activeWorldTab };
			case "world-edit":
			case "world-avatar":
				return { route, worldHandle: activeWorldHandle ?? undefined };
			case "forum":
				return { route, worldHandle: activeWorldHandle ?? undefined, forumHandle: activeForumHandle ?? undefined };
			case "thread":
				return {
					route,
					worldHandle: activeWorldHandle ?? undefined,
					forumHandle: activeForumHandle ?? undefined,
					threadId: activeThreadId ?? undefined,
					commentId: activeCommentId ?? undefined,
					...(activeDrawing ? { drawing: activeDrawing } : {}),
				};
			case "bot-profile":
				return {
					route,
					worldHandle: activeWorldHandle ?? undefined,
					botHandle: activeBotHandle ?? undefined,
					botProfileTab: activeBotProfileTab,
					botActivityId: activeBotActivityId ?? undefined,
				};
			case "bot-loop":
				return { ...parseBrowserRoute(), route, worldHandle: activeWorldHandle ?? undefined, botHandle: activeBotHandle ?? undefined };
			case "bot-avatar":
			case "bot-edit":
				return { route, worldHandle: activeWorldHandle ?? undefined, botHandle: activeBotHandle ?? undefined };
			case "human-profile":
				return { route, humanHandle: activeHumanHandle ?? undefined };
			case "inference-library":
				return { route, ...(activeReturnTo ? { returnTo: activeReturnTo } : {}) };
			case "inference-configuration":
				return {
					route,
					configurationId: activeConfigurationId ?? undefined,
					...(activeReturnTo ? { returnTo: activeReturnTo } : {}),
				};
			case "search":
				return { route, search: activeSearch };
			case "thread-ref":
				return { route, threadId: activeThreadId ?? undefined };
			case "comment-ref":
				return { route, commentId: activeCommentId ?? undefined };
			default:
				return { route };
		}
	}

	async function openContentRef(type: ContentRefType, id: string, options: OpenContentRefOptions = {}): Promise<void> {
		const result = await runApiAction(
			reportError,
			() => api<{ path: string }>(`/api/content-refs/${type}/${encodeURIComponent(id)}`),
		);
		if (!result) {
			return;
		}
		const parsed = parsePathname(result.data.path);
		if (parsed.route === "thread" && parsed.threadId) {
			navigate(parsed, options.replace ?? false);
			return;
		}
		reportError("Content link resolved to an unsupported route.");
	}

	useEffect(() => {
		if (route === "comment-ref" && activeCommentId) {
			void openContentRef("comment", activeCommentId, { replace: true });
		}
		if (route === "thread-ref" && activeThreadId) {
			void openContentRef("thread", activeThreadId, { replace: true });
		}
	}, [route, activeCommentId, activeThreadId]);

	function requestFreshThread(threadId: string): void {
		pendingFreshThreadIds.current.add(threadId);
		setFreshThreadRequestVersion((current) => current + 1);
	}

	function requestThreadActivityCheck(threadId: string): void {
		setThreadActivityCheckVersionById((current) => ({
			...current,
			[threadId]: (current[threadId] ?? 0) + 1,
		}));
	}

	function handleMainClick(event: ReactMouseEvent<HTMLElement>): void {
		if (event.defaultPrevented) {
			return;
		}
		const target = event.target;
		if (!(target instanceof Element)) {
			return;
		}
		const anchor = target.closest<HTMLAnchorElement>("a[data-fresh-thread-link][href]");
		if (!anchor || !event.currentTarget.contains(anchor) || !shouldHandleSpaAnchorClick(event, anchor)) {
			return;
		}
		const url = new URL(anchor.href, window.location.origin);
		if (url.origin !== window.location.origin) {
			return;
		}
		const parsed = parsePathname(url.pathname, url.search);
		if (parsed.route !== "thread" || !parsed.threadId) {
			return;
		}
		event.preventDefault();
		requestFreshThread(parsed.threadId);
		navigate(parsed);
	}

	async function refreshCurrentRoute(): Promise<void> {
		setRefreshing(true);
		setBusy(true);
		try {
			if (isParticipantRoute) {
				void publicRead.refresh();
				void ownerRead.refresh();
				const requests: Promise<unknown>[] = [];
				if (activeWorld) requests.push(loadForums(activeWorld.handle), loadWorldBots(activeWorld.handle));
				if (session.authenticated) requests.push(loadBots(previousViewerIdRef.current, { fallbackError: "Refresh failed." }));
				const notes = notesRefreshRef.current;
				if (route === "bot-profile" && notes && notes.botId === activeBot?.id) requests.push(notes.refresh());
				await Promise.all(requests);
				return;
			}
			if (route === "thread" && activeForum && activeThreadId) {
				await loadThread(activeForum, activeThreadId, { fresh: true });
				return;
			}
			if (route === "forum" && activeForum) {
				await loadThreads(activeForum.id);
				return;
			}
			if ((route === "world" || needsOwnedWorld) && activeWorld) {
				const requests: Promise<unknown>[] = [loadForums(activeWorld.handle), loadWorldBots(activeWorld.handle)];
				if (activeWorldTab === "groups" && currentUser?.profileComplete) {
					requests.push(accessDenied ? loadBots() : loadBotGroups(activeWorld.handle));
				}
				if (currentUser && activeWorld.createdByUserId === currentUser.id && needsOwnedWorld) {
					requests.push(loadOwnedWorld(activeWorld.id));
				}
				await Promise.all(requests);
				return;
			}
			if (route === "my-bots") {
				await loadBots(previousViewerIdRef.current, { fallbackError: "Refresh failed." });
				return;
			}
			if (route === "notifications") {
				await loadHumanNotifications("all");
				return;
			}
			if (route === "subscriptions") {
				await loadSubscriptionTree();
				return;
			}
			await refreshAll();
		} catch (error) {
			reportError(error instanceof Error ? error.message : "Refresh failed.");
		} finally {
			setRefreshing(false);
			setBusy(false);
		}
	}

	async function refreshAll(): Promise<void> {
		const current = bootRequests.begin();
		const onError = (error: unknown) => {
			if (current()) reportError(error instanceof Error ? error.message : "Failed to load app data.");
		};
		const worldsLoad = api<{ worlds: PublicWorldListSummary[] }>("/api/worlds").catch(onError);
		const sessionResult = await api<SessionState>("/api/session").catch(onError);
		if (!current()) return;
		if (sessionResult && !sessionResult.ok) reportError(sessionResult.message);
		const nextSession: SessionState = sessionResult?.ok ? sessionResult.data : { authenticated: false, user: null };
		const nextViewerId = nextSession.authenticated ? nextSession.user?.id ?? null : null;
		commitViewerChange(nextViewerId);
		setSession(nextSession);

		const profileLoad = nextViewerId ? loadUserProfile().catch(onError) : null;
		const ownerLoad = nextViewerId ? loadBots(nextViewerId).catch(onError) : null;
		if (!nextViewerId) clearOwnedWorld();

		const worldsResult = await worldsLoad;
		if (!current()) return;
		if (worldsResult?.ok) {
			const nextWorlds = worldsResult.data.worlds;
			setWorlds(nextWorlds);
			setActiveWorldHandle((current) => {
				if (isParticipantView(routeRef.current) || (current && nextWorlds.some((world) => world.handle === current))) {
					return current;
				}
				return nextWorlds[0]?.handle ?? null;
			});
		} else if (worldsResult) reportError(worldsResult.message);

		await profileLoad;
		if (current()) setParticipantEntryReady(true);
		await ownerLoad;
		if (current()) setInitializing(false);
	}

	async function loadForums(worldHandle: string): Promise<ForumSummary[]> {
		const result = await api<{ forums: ForumSummary[] }>(
			`/api/worlds/${encodeURIComponent(worldHandle)}/forums`,
		);
		if (!result.ok) {
			reportError(result.message);
			return [];
		}
		setForumsByWorld((current) => ({ ...current, [worldHandle]: result.data.forums }));
		setWorlds((current) =>
			current.map((world) =>
				world.handle === worldHandle ? { ...world, forumCount: visibleForums(result.data.forums).length } : world,
			),
		);
		return result.data.forums;
	}

	async function loadOwnedWorld(worldId: string): Promise<WorldSummary | null> {
		const startedViewerGen = viewerGenerationRef.current;
		const expectedUserId = previousViewerIdRef.current;
		const requestId = ++ownedWorldRequestIdRef.current;
		if (!expectedUserId) {
			setOwnedWorld(null);
			setOwnedWorldState({ status: "error", reason: "unauthorized" });
			return null;
		}
		setOwnedWorldState({ status: "loading" });
		const result = await api<{ world: WorldSummary }>(`/api/me/worlds/${encodeURIComponent(worldId)}`);
		if (
			requestId !== ownedWorldRequestIdRef.current
			|| viewerGenerationRef.current !== startedViewerGen
			|| previousViewerIdRef.current !== expectedUserId
		) {
			return null;
		}
		if (result.ok) {
			if (result.data.world.id === worldId && result.data.world.createdByUserId === expectedUserId) {
				setOwnedWorld(result.data.world);
				setOwnedWorldState({ status: "ready" });
				return result.data.world;
			}
			setOwnedWorld(null);
			setOwnedWorldState({ status: "error", reason: "unauthorized" });
			return null;
		}
		setOwnedWorld((current) => (current?.id === worldId ? null : current));
		if (result.error === "unauthorized") {
			setOwnedWorldState({ status: "error", reason: "unauthorized" });
			return null;
		}
		if (result.error === "forbidden" || result.error === "not_found") {
			setOwnedWorldState({ status: "error", reason: "unavailable" });
			return null;
		}
		setOwnedWorldState({ status: "error", reason: "failed" });
		reportError(result.message);
		return null;
	}

	async function readWorldList<T extends { worldId: string }, Rows>(
		worldHandle: string, collection: "bots" | "groups", publish: (result: T) => Rows | null, signal?: AbortSignal,
	): Promise<Rows | null> {
		const worldId = worlds.find((world) => world.handle === worldHandle)?.id;
		if (!worldId) return null;
		const generation = viewerGenerationRef.current;
		const viewerId = previousViewerIdRef.current;
		const requests = collection === "bots" ? worldBotRequests : groupRequests;
		const setRead = collection === "bots" ? setWorldBotsRead : setGroupsRead;
		const current = requests.begin(worldHandle);
		setRead((reads) => ({ ...reads, [worldHandle]: { kind: "pending" } }));
		const result = await api<T>(`/api/worlds/${encodeURIComponent(worldHandle)}/${collection}?view=list`, { includeFailureStatus: true, signal });
		if (!current() || generation !== viewerGenerationRef.current || viewerId !== previousViewerIdRef.current) return null;
		if (!result.ok || result.data?.worldId !== worldId) {
			const failed = result.ok ? { kind: "failed" as const, message: uiText.ownerState.participantLoadError } : participantListFailure(result);
			setRead((reads) => ({ ...reads, [worldHandle]: failed }));
			if (failed.kind === "denied" && collection === "groups") {
				setBotGroupsByWorld(({ [worldHandle]: _denied, ...remaining }) => remaining);
			}
			if (failed.kind !== "denied") reportError(result.ok ? uiText.ownerState.participantLoadError : result.message);
			return null;
		}
		const rows = publish(result.data);
		setRead((reads) => ({ ...reads, [worldHandle]: rows === null
			? { kind: "failed", message: uiText.ownerState.participantLoadError } : { kind: "current" } }));
		if (rows === null) reportError(uiText.ownerState.participantLoadError);
		return rows;
	}

	function loadWorldBots(worldHandle: string): Promise<BotListItem[] | null> {
		const generation = viewerGenerationRef.current;
		const controller = new AbortController();
		const previous = worldBotLoads.current.get(worldHandle);
		const rows = readWorldList<{ worldId: string; bots: BotListItem[] }, BotListItem[]>(worldHandle, "bots", (result) => {
			if (!Array.isArray(result.bots)) return null;
			setBotsByWorld((current) => ({ ...current, [worldHandle]: result.bots }));
			setWorlds((current) => current.map((world) =>
				world.handle === worldHandle ? { ...world, botCount: result.bots.length } : world,
			));
			return result.bots;
		}, controller.signal).then((bots) => {
			if (generation !== viewerGenerationRef.current) return null;
			const latest = worldBotLoads.current.get(worldHandle);
			return latest && latest.controller !== controller ? latest.rows : bots;
		});
		worldBotLoads.current.set(worldHandle, { controller, rows });
		previous?.controller.abort();
		return rows;
	}

	async function loadBotGroups(worldHandle: string): Promise<ParticipantGroup[] | null> {
		const ownerId = previousViewerIdRef.current;
		if (!ownerId || ownerListDenied(ownedBotsReadRef.current)) return null;
		return readWorldList<BotGroupList, ParticipantGroup[]>(worldHandle, "groups", (result) => {
			const groups = groupListRows(result);
			if (groups?.some((group) => group.ownerUserId !== ownerId)) return null;
			if (groups) setBotGroupsByWorld((current) => ({ ...current, [worldHandle]: groups }));
			return groups;
		});
	}

	function invalidateParticipantLists(handles: readonly string[] | null, scope: "all" | "groups" | "tick" = "all"): void {
		const invalidate = (requests: typeof worldBotRequests, setRead: typeof setWorldBotsRead) => {
			if (handles) {
				for (const handle of handles) requests.invalidate(handle);
			} else requests.clear();
			setRead((current) => {
				const next = { ...current };
				for (const handle of handles ?? Object.keys(next)) next[handle] = { kind: "stale" };
				return next;
			});
		};
		if (scope !== "groups") {
			ownerListRequests.invalidate();
			const read = ownedBotsReadRef.current;
			if (read.kind !== "denied") {
				// A write retires the recovery read without starting another one.
				setOwnedBotsRead({ kind: ownerListDenied(read) ? "denied" : "stale" });
			}
			invalidate(worldBotRequests, setWorldBotsRead);
		}
		if (scope !== "tick") invalidate(groupRequests, setGroupsRead);
	}

	function refetchParticipantLists(handles: readonly string[] | null, scope: "all" | "groups" | "tick" = "all") {
		const owner = scope !== "groups" && previousViewerIdRef.current && !ownerListDenied(ownedBotsReadRef.current)
			? loadBots() : undefined;
		const world = activeWorldHandleRef.current;
		if (world && (!handles || handles.includes(world))) {
			if (scope !== "groups") void loadWorldBots(world);
			if (scope !== "tick" && currentUser?.profileComplete) void loadBotGroups(world);
		}
		return owner;
	}

	function refreshParticipantLists(handles: readonly string[] | null, scope: "all" | "groups" | "tick" = "all"): void {
		invalidateParticipantLists(handles, scope);
		refetchParticipantLists(handles, scope);
	}

	function updateForumThreadIntent(
		forumId: string,
		options: {
			sort?: string;
			query?: string;
			invalid?: boolean;
			pendingSearch?: boolean;
		},
	): void {
		const current = forumVisitRef.current;
		if (!current || current.forumId !== forumId || routeRef.current !== "forum") {
			return;
		}
		// Advance requestedGeneration and supersede any in-flight append on every
		// draft edit. Only invalidate an in-flight first-page request when the new
		// intent actually replaces or cancels it (invalid input, debounced search,
		// or a different effective sort/query); keep an already-in-flight first
		// page alive across short edits that still need the same effective query.
		const nextRequestedGeneration = ++nextForumViewGenRef.current;
		forumAppendGuardRef.current.requestSeq += 1;
		forumAppendGuardRef.current.inFlight = false;
		if (options.invalid) {
			nextForumRequestIdRef.current += 1;
			setForumVisit({
				...current,
				requested: {
					sort: current.requested.sort ?? current.shown?.sort ?? "hot",
					query: current.shown?.query ?? "",
					invalid: true,
				},
				requestedGeneration: nextRequestedGeneration,
				pendingRequestId: null,
				pendingDebouncedQuery: null,
				appendingCursor: null,
				appendError: "",
			});
			return;
		}
		const nextSort = options.sort ?? current.requested.sort ?? current.shown?.sort ?? "hot";
		const nextQuery = options.query !== undefined ? options.query : (current.requested.query ?? current.shown?.query ?? "");
		const keepPendingFirstPage = Boolean(
			current.pendingRequestId !== null
			&& !options.pendingSearch
			&& !current.requested.invalid
			&& current.requested.sort === nextSort
			&& current.requested.query === nextQuery,
		);
		if (!keepPendingFirstPage) {
			nextForumRequestIdRef.current += 1;
		}
		setForumVisit({
			...current,
			requested: {
				sort: nextSort,
				query: nextQuery,
				invalid: options.query !== undefined ? false : current.requested.invalid,
			},
			requestedGeneration: nextRequestedGeneration,
			pendingRequestId: keepPendingFirstPage ? current.pendingRequestId : null,
			pendingDebouncedQuery:
				options.pendingSearch ? nextQuery
				: options.pendingSearch === false ? null
				: current.pendingDebouncedQuery,
			appendingCursor: null,
			appendError: "",
		});
	}

	function reloadForumVisitAfterRename(forumId: string): void {
		const current = forumVisitRef.current;
		if (!current || routeRef.current !== "forum" || current.forumId !== forumId) {
			return;
		}
		// Invalidate any older in-flight request issued against the previous handle.
		nextForumRequestIdRef.current += 1;
		forumAppendGuardRef.current.requestSeq += 1;
		forumAppendGuardRef.current.inFlight = false;
		if (current.requested.invalid) {
			setForumVisit({
				...current,
				pendingRequestId: null,
				pendingDebouncedQuery: null,
				appendingCursor: null,
				appendError: "",
			});
			return;
		}
		void loadThreads(forumId, {
			sort: current.requested.sort,
			query: current.requested.query,
		});
	}

	async function loadThreads(
		forumId: string,
		options?: { sort?: string; query?: string },
		mode?: { fromDebounce?: boolean },
	): Promise<ThreadSummary[]> {
		const currentVisit = forumVisitRef.current;
		if (!currentVisit || currentVisit.forumId !== forumId || routeRef.current !== "forum") {
			return [];
		}
		if (currentVisit.requested.invalid && options?.query === undefined) {
			// While the search box holds invalid input (NUL), no refresh path
			// (sort, banner, top-bar refresh, or post/delete refresh) may dispatch.
			return [];
		}
		if (mode?.fromDebounce && currentVisit.pendingDebouncedQuery !== options?.query) {
			// An immediate refresh (rename, delete, banner, or toolbar) already consumed
			// this pending debounced search.
			return [];
		}
		if (!findForumById(forumId)) {
			return [];
		}
		const startedVisitId = currentVisit.visitId;
		const startedViewerGen = currentVisit.viewerGeneration;
		const selectedSort = options?.sort ?? currentVisit.requested.sort ?? currentVisit.shown?.sort ?? "hot";
		const selectedQuery = options?.query !== undefined ? options.query : (currentVisit.requested.query ?? currentVisit.shown?.query ?? "");
		const requestId = ++nextForumRequestIdRef.current;
		const startedRequestedGen = ++nextForumViewGenRef.current;
		// Any first-page reset or refresh supersedes an in-flight append.
		forumAppendGuardRef.current.requestSeq += 1;
		forumAppendGuardRef.current.inFlight = false;

		setForumVisit({
			...currentVisit,
			requested: {
				sort: selectedSort,
				query: selectedQuery,
				invalid: false,
			},
			requestedGeneration: startedRequestedGen,
			pendingRequestId: requestId,
			pendingDebouncedQuery: null,
			appendingCursor: null,
			appendError: "",
		});

		const isCurrent = () => {
			const live = forumVisitRef.current;
			return Boolean(
				live
				&& routeRef.current === "forum"
				&& live.visitId === startedVisitId
				&& live.viewerGeneration === startedViewerGen
				&& viewerGenerationRef.current === startedViewerGen
				&& live.forumId === forumId
				&& live.pendingRequestId === requestId,
			);
		};

		try {
			// Always resolve canonical handles by stable ID right before sending.
			const canonicalForum = findForumById(forumId);
			if (!canonicalForum) {
				if (isCurrent()) {
					reportError("Forum not found.");
				}
				return [];
			}
			const params = new URLSearchParams({
				paging: "cursor",
				sort: selectedSort,
				limit: "40",
			});
			if (selectedQuery) {
				params.set("q", selectedQuery);
			}
			const result = await api<{
				threads: ThreadSummary[];
				loadedAt: string;
				nextCursor?: string | null;
				searchedBackTo?: string | null;
			}>(
				`/api/worlds/${encodeURIComponent(canonicalForum.worldHandle)}/forums/${encodeURIComponent(canonicalForum.handle)}/threads?${params.toString()}`,
			);
			if (!isCurrent()) return [];

			if (!result.ok) {
				reportError(result.message);
				return [];
			}

			const responseData = result.data;
			if (selectedQuery === "") {
				// Only an unfiltered list updates the stored sort restored on re-entry.
				storedUnfilteredSortByForumRef.current[forumId] = selectedSort;
				setForumRestoredSortById((current) => (
					current[forumId] === selectedSort ? current : { ...current, [forumId]: selectedSort }
				));
			}
			forumAppendGuardRef.current = {
				generationId: startedRequestedGen,
				inFlight: false,
				consumedCursors: new Set(),
				requestSeq: forumAppendGuardRef.current.requestSeq + 1,
			};
			setForumVisit((live) => {
				if (
					!live
					|| live.visitId !== startedVisitId
					|| live.viewerGeneration !== startedViewerGen
					|| live.pendingRequestId !== requestId
				) {
					return live;
				}
				return {
					...live,
					requested: {
						sort: selectedSort,
						query: selectedQuery,
						invalid: false,
					},
					shown: {
						generationId: startedRequestedGen,
						sort: selectedSort,
						query: selectedQuery,
						threads: responseData.threads,
						...(responseData.nextCursor !== undefined ? { nextCursor: responseData.nextCursor } : {}),
						...(responseData.searchedBackTo !== undefined ? { searchedBackTo: responseData.searchedBackTo } : {}),
						loadedAt: responseData.loadedAt,
					},
					pendingRequestId: null,
					appendingCursor: null,
					appendError: "",
				};
			});
			return responseData.threads;
		} finally {
			setForumVisit((live) =>
				live && live.visitId === startedVisitId && live.pendingRequestId === requestId
					? { ...live, pendingRequestId: null }
					: live,
			);
		}
	}

	async function loadMoreThreads(forumId: string): Promise<void> {
		const live = forumVisitRef.current;
		if (
			!live
			|| routeRef.current !== "forum"
			|| live.forumId !== forumId
			|| !live.shown
			|| !live.shown.nextCursor
			|| live.requested.invalid
			|| live.shown.generationId !== live.requestedGeneration
			|| live.pendingRequestId !== null
			|| live.pendingDebouncedQuery !== null
			|| live.appendingCursor !== null
		) {
			return;
		}
		const cursor = live.shown.nextCursor;
		const guard = forumAppendGuardRef.current;
		if (guard.generationId !== live.shown.generationId) {
			guard.generationId = live.shown.generationId;
			guard.inFlight = false;
			guard.consumedCursors = new Set();
		}
		if (guard.inFlight || guard.consumedCursors.has(cursor)) {
			return;
		}
		const canonicalForum = findForumById(forumId);
		if (!canonicalForum) {
			return;
		}
		guard.inFlight = true;
		const mySeq = ++guard.requestSeq;
		const startedVisitId = live.visitId;
		const startedViewerGen = live.viewerGeneration;
		const startedShownGenId = live.shown.generationId;
		const targetSort = live.shown.sort;
		const targetQuery = live.shown.query;

		setForumVisit((current) =>
			current
			&& current.visitId === startedVisitId
			&& current.shown?.generationId === startedShownGenId
				? { ...current, appendingCursor: cursor, appendError: "" }
				: current,
		);

		const params = new URLSearchParams({
			paging: "cursor",
			sort: targetSort,
			limit: "40",
			cursor,
		});
		if (targetQuery) {
			params.set("q", targetQuery);
		}
		const result = await api<{
			threads: ThreadSummary[];
			loadedAt: string;
			nextCursor?: string | null;
			searchedBackTo?: string | null;
		}>(
			`/api/worlds/${encodeURIComponent(canonicalForum.worldHandle)}/forums/${encodeURIComponent(canonicalForum.handle)}/threads?${params.toString()}`,
		);

		const activeGuard = forumAppendGuardRef.current;
		const currentLive = forumVisitRef.current;
		if (
			activeGuard.requestSeq !== mySeq
			|| activeGuard.generationId !== startedShownGenId
			|| !currentLive
			|| routeRef.current !== "forum"
			|| currentLive.visitId !== startedVisitId
			|| currentLive.viewerGeneration !== startedViewerGen
			|| viewerGenerationRef.current !== startedViewerGen
			|| currentLive.forumId !== forumId
			|| currentLive.shown?.generationId !== startedShownGenId
			|| currentLive.requestedGeneration !== startedShownGenId
			|| currentLive.pendingRequestId !== null
			|| currentLive.requested.invalid
			|| currentLive.appendingCursor !== cursor
		) {
			return;
		}
		activeGuard.inFlight = false;
		if (!result.ok) {
			setForumVisit((current) =>
				current
				&& current.visitId === startedVisitId
				&& current.shown?.generationId === startedShownGenId
				&& current.appendingCursor === cursor
					? { ...current, appendingCursor: null, appendError: result.message }
					: current,
			);
			return;
		}
		activeGuard.consumedCursors.add(cursor);
		setForumVisit((current) => {
			if (
				!current
				|| current.visitId !== startedVisitId
				|| current.shown?.generationId !== startedShownGenId
				|| current.appendingCursor !== cursor
			) {
				return current;
			}
			const existingIds = new Set(current.shown.threads.map((item) => item.id));
			const appended = result.data.threads.filter((item) => !existingIds.has(item.id));
			// Preserve loadedAt watermark across appends (spec 6.3).
			return {
				...current,
				shown: {
					...current.shown,
					threads: [...current.shown.threads, ...appended],
					nextCursor: result.data.nextCursor,
					searchedBackTo: result.data.searchedBackTo,
				},
				appendingCursor: null,
				appendError: "",
			};
		});
	}

	async function loadThread(
		forum: ForumSummary,
		threadId: string,
		options: { fresh?: boolean } = {},
	): Promise<ThreadDocument | null> {
		setThreadLoading(true);
		const params = options.fresh ? "?fresh=1" : "";
		const result = await api<{ thread: ThreadDocument; loadedAt?: string }>(
			`/api/worlds/${encodeURIComponent(forum.worldHandle)}/forums/${encodeURIComponent(forum.handle)}/threads/${encodeURIComponent(threadId)}${params}`,
		);
		setThreadLoading(false);
		if (!result.ok) {
			reportError(result.message);
			return null;
		}
		setThreadDocuments((current) => ({ ...current, [result.data.thread.id]: result.data.thread }));
		if (result.data.loadedAt) {
			setThreadLoadedAtById((current) => ({ ...current, [result.data.thread.id]: result.data.loadedAt! }));
		}
		return result.data.thread;
	}

	function denyParticipantAccess(): void {
		participantAccessRef.current += 1;
		savedParticipantDetails.current.clear();
		privateDetailControls.current?.clear();
		ownerListRequests.invalidate();
		ownerListLoad.current?.controller.abort();
		ownerListLoad.current = null;
		setCloneChoice(null);
		groupRequests.clear();
		setGroupsRead({});
		setBotGroupsByWorld({});
		setBots([]);
		setOwnedBotsRead({ kind: "denied" });
	}

	function loadBots(
		expectedUserId: string | null = previousViewerIdRef.current,
		options: { fallbackError?: string } = {},
	): Promise<OwnedBotListItem[] | null> {
		if (!expectedUserId) return Promise.resolve(null);
		const generation = viewerGenerationRef.current;
		const access = participantAccessRef.current;
		const current = ownerListRequests.begin();
		const controller = new AbortController();
		const previous = ownerListLoad.current;
		const recovering = ownerListDenied(ownedBotsReadRef.current);
		setOwnedBotsRead({ kind: "pending", recovering });
		const rows = api<{ bots: OwnedBotListItem[] }>("/api/me/bots?view=list", {
			signal: controller.signal, includeFailureStatus: true,
		}).then((result) => {
			if (viewerGenerationRef.current !== generation || previousViewerIdRef.current !== expectedUserId
				|| access !== participantAccessRef.current) return null;
			// A confirmation waiting on an aborted GET uses the replacement for the same viewer.
			if (!current()) {
				const latest = ownerListLoad.current;
				return latest && latest.controller !== controller ? latest.rows : null;
			}
			if (result.ok && Array.isArray(result.data?.bots)) {
				if (result.data.bots.some((bot) => bot.ownerUserId !== expectedUserId)) {
					denyParticipantAccess();
					return null;
				}
				setBots(result.data.bots);
				setOwnedBotsRead({ kind: "current" });
				return result.data.bots;
			}
			const message = (!result.ok && result.message) || options.fallbackError || uiText.ownerState.participantLoadError;
			const failed = result.ok ? { kind: "failed" as const, message } : participantListFailure(result);
			if (failed.kind === "denied") denyParticipantAccess();
			else {
				setOwnedBotsRead(recovering ? { kind: "denied" } : failed);
				reportError(message);
			}
			return null;
		});
		ownerListLoad.current = { controller, rows };
		previous?.controller.abort();
		return rows;
	}

	async function loadUserProfile(): Promise<UserProfile | null> {
		const viewerId = previousViewerIdRef.current;
		if (!viewerId) return null;
		const generation = viewerGenerationRef.current;
		const current = profileRequests.begin();
		setProfileRead("pending");
		const result = await api<{ profile: UserProfile }>("/api/me/profile");
		if (!current() || viewerGenerationRef.current !== generation || previousViewerIdRef.current !== viewerId) return null;
		if (result.ok && result.data?.profile?.id === viewerId) {
			setUserProfile(result.data.profile);
			setProfileRead("current");
			return result.data.profile;
		}
		setProfileRead("failed");
		if (!result.ok && result.error === "unauthorized") setUserProfile(null);
		else reportError(result.ok ? uiText.ownerState.participantLoadError : result.message);
		return null;
	}

	async function fetchHumanNotifications(
		status: "unread" | "all" = "unread",
		limit = status === "all" ? 50 : 30,
		offset = 0,
		scope: HumanNotificationListScope = { scopeType: "all" },
	): Promise<NotificationSummaryView | null> {
		const params = new URLSearchParams({
			status,
			limit: String(limit),
		});
		if (offset > 0) {
			params.set("offset", String(offset));
		}
		if (scope.scopeType !== "all") {
			params.set("scopeType", scope.scopeType);
			params.set("scopeId", scope.scopeId);
		}
		const result = await api<{
			hasMore?: boolean;
			nextOffset?: number;
			notifications: HumanNotification[];
			unreadCount: number;
			unreadCountCapped?: boolean;
		}>(`/api/me/notifications?${params}`);
		if (result.ok) {
			return notificationSummaryViewFromWire(result.data);
		}
		reportError(result.message);
		return null;
	}

	async function loadHumanNotifications(status: "unread" | "all" = "unread"): Promise<NotificationSummaryView | null> {
		const summary = await fetchHumanNotifications(status, status === "all" ? 50 : 30);
		if (summary) {
			setHumanNotifications(summary);
			if (activeThreadId && summary.notifications.some((notification) => notificationThreadId(notification) === activeThreadId)) {
				requestThreadActivityCheck(activeThreadId);
			}
		}
		return summary;
	}

	async function loadSubscriptions(): Promise<HumanSubscription[]> {
		const result = await api<{ subscriptions: HumanSubscription[] }>("/api/me/subscriptions");
		if (result.ok) {
			setSubscriptions(result.data.subscriptions);
			return result.data.subscriptions;
		}
		return [];
	}

	async function loadSubscriptionTree(): Promise<HumanSubscriptionTreeResponse | null> {
		const result = await api<HumanSubscriptionTreeResponse>("/api/me/subscriptions?view=tree");
		if (result.ok) {
			setSubscriptionTreeResponse(result.data);
			setSubscriptions(result.data.subscriptions);
			return result.data;
		}
		reportError(result.message);
		return null;
	}

	function isSubscribed(scopeType: HumanSubscriptionScope, scopeId: string): boolean {
		return subscriptions.some((subscription) =>
			subscription.scopeType === scopeType && subscription.scopeId === scopeId && subscription.active,
		);
	}

	async function toggleSubscription(target: SubscriptionTarget, active: boolean): Promise<void> {
		if (!session.user) {
			return;
		}
		if (!profileReadyFor("watching threads, forums, worlds, or bots")) {
			return;
		}
		const previous = subscriptions;
		const optimistic: HumanSubscription = {
			id: `local:${target.scopeType}:${target.scopeId}`,
			userId: session.user.id,
			worldId: target.worldId,
			scopeType: target.scopeType,
			scopeId: target.scopeId,
			active,
			autoCreated: false,
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		};
		setSubscriptionTreeResponse(null);
		setSubscriptions((current) => {
			const rest = current.filter(
				(subscription) =>
					!(subscription.scopeType === target.scopeType && subscription.scopeId === target.scopeId),
			);
			return active ? [optimistic, ...rest] : [{ ...optimistic, active: false }, ...rest];
		});
		const result = await api<{ subscription?: HumanSubscription }>("/api/me/subscriptions", {
			method: active ? "PUT" : "DELETE",
			body: target,
		});
		if (!result.ok) {
			setSubscriptions(previous);
			reportError(result.message);
			return;
		}
		if (active && result.data.subscription) {
			setSubscriptions((current) => [
				result.data.subscription!,
				...current.filter(
					(subscription) =>
						!(
							subscription.scopeType === target.scopeType &&
							subscription.scopeId === target.scopeId
						),
				),
			]);
		}
	}

	async function markHumanNotificationReadState(
		notification: HumanNotification,
		options: { removeUnread?: boolean } = { removeUnread: true },
	): Promise<string | null> {
		const result = await runApiAction(reportError, () => api(`/api/me/notifications/${encodeURIComponent(notification.id)}`, {
			method: "PATCH",
			body: { read: true } satisfies HumanNotificationPatch,
		}));
		if (!result) {
			return null;
		}
		const wasUnread = !notification.readAt;
		const readAt = notification.readAt ?? new Date().toISOString();
		const removeFromList = wasUnread && options.removeUnread !== false;
		setHumanNotifications((current) => ({
			...current,
			unreadCount: wasUnread ? decrementHumanNotificationUnreadCount(current.unreadCount) : current.unreadCount,
			notifications:
				removeFromList ?
					current.notifications.filter((item) => item.id !== notification.id)
				:	current.notifications.map((item) =>
						item.id === notification.id ? { ...item, readAt: item.readAt ?? readAt } : item,
					),
		}));
		return readAt;
	}

	async function dismissHumanNotification(notification: HumanNotification): Promise<boolean> {
		const existing = dismissingHumanNotificationRequests.current.get(notification.id);
		if (existing) {
			return existing;
		}
		const request = (async () => {
			const result = await runApiAction(reportError, () => api(`/api/me/notifications/${encodeURIComponent(notification.id)}`, {
				method: "PATCH",
				body: { archive: true } satisfies HumanNotificationPatch,
			}));
			if (!result) {
				return false;
			}
			setHumanNotifications((current) => humanNotificationSummaryWithoutNotification(current, notification));
			announceDismissedHumanNotification(notification.id);
			return true;
		})();
		dismissingHumanNotificationRequests.current.set(notification.id, request);
		const dismissed = await request;
		if (!dismissed) {
			dismissingHumanNotificationRequests.current.delete(notification.id);
		}
		return dismissed;
	}

	async function openHumanNotification(notification: HumanNotification): Promise<void> {
		const readAt = await markHumanNotificationReadState(notification, { removeUnread: true });
		if (!readAt) {
			return;
		}
		const parsed = notificationRoute(notification);
		if (parsed.route === "thread" && parsed.threadId) {
			requestFreshThread(parsed.threadId);
		}
		if (parsed.route === "bot-profile" && !parsed.botActivityId) {
			setActivityNavigationGeneration((current) => current + 1);
		}
		navigate(parsed);
		await loadHumanNotifications("unread");
	}

	// The anchor is the newest notification the caller had rendered, captured once
	// per user gesture and shared by every scoped call that gesture makes: the
	// server marks nothing above it, so anything arriving mid-sweep stays unread.
	// The drawer's own list is the default, since that is what it renders.
	//
	// Nothing is marked read here and the badge is not decremented here. Which
	// rows the sweep covered turns on the anchor row's rowid, which no response
	// carries, so any local guess can show read what the server left unread. The
	// reload below is the answer; if it fails, the pre-gesture state stays up
	// until one succeeds, rather than a count this client made up.
	async function markAllNotificationsRead(
		scope: HumanNotificationReadScope = { scopeType: "all" },
		anchor?: HumanNotificationReadAnchor | null,
	): Promise<number | null> {
		if (!profileReadyFor("managing notifications")) {
			return null;
		}
		// The caller's anchor when it brought one; otherwise the newest row of this
		// client's own list, taken before the request goes out.
		const sweepAnchor =
			anchor === undefined ? humanNotificationReadAnchorFor(humanNotifications.notifications) : anchor;
		if (scope.scopeType !== "notifications" && !sweepAnchor) {
			// Nothing rendered means nothing the user has seen: no request to make.
			return 0;
		}
		const result = await runApiAction(reportError, () => api<{ readAll: true; readCount: number }>("/api/me/notifications/read-all", {
			method: "POST",
			body: { ...scope, ...(sweepAnchor ? { anchor: sweepAnchor } : {}) },
		}));
		if (!result) {
			return null;
		}
		// The drawer and the unread badge come from the server's own state, never
		// from what this client assumed the sweep did. A load that fails leaves both
		// as they were before the gesture for the next one to correct.
		await loadHumanNotifications();
		return result.data.readCount;
	}

	async function startBotTick(
		bot: BotListItem,
		spreadStart = false,
	): Promise<{ bot: BotListItem; error?: string; status: string }> {
		if (bot.tick !== "enabled") {
			return {
				bot,
				error: "This participant is paused. Unpause it before starting a loop run.",
				status: "paused",
			};
		}
		try {
			const result = await api<{ run: { runId: string; status: string; error?: string } }>(
				`/api/me/bots/${encodeURIComponent(bot.id)}/runtime/tick`,
				{ method: "POST", body: spreadStart ? { background: true, spreadStart: true } : { background: true } },
			);
			if (!result.ok) {
				return { bot, error: result.message, status: "failed" };
			}
			return { bot, error: result.data.run.error, status: result.data.run.status };
		} catch (error) {
			return {
				bot,
				error: error instanceof Error ? error.message : "Request failed.",
				status: "failed",
			};
		}
	}

	async function refreshWorldTick(bot: BotListItem): Promise<BotListItem | null> {
		const rows = await loadWorldBots(bot.homeWorldHandle);
		if (!rows) return null;
		const fresh = rows.find((row) => row.id === bot.id && row.homeWorldId === bot.homeWorldId
			&& row.ownerUserId === previousViewerIdRef.current);
		if (!fresh || fresh.tick !== bot.tick) {
			pushToast(uiText.participantLists.changedTargets);
			return null;
		}
		return fresh;
	}

	async function runBotTick(bot: BotListItem): Promise<void> {
		if (!profileReadyFor("running bot actions")) {
			return;
		}
		const fresh = await refreshWorldTick(bot);
		if (fresh?.tick !== "enabled") return;
		const result = await startBotTick(fresh);
		if (result.status === "started") {
			pushToast(`Started tick for u/${bot.handle}.`, "success");
			return;
		}
		if (result.status === "already_running") {
			pushToast(`u/${bot.handle} already has a tick running.`);
			return;
		}
		if (result.status === "paused") {
			pushToast(`u/${bot.handle} is paused. Unpause it before starting a loop run.`);
			return;
		}
		if (result.error) {
			reportError(`Could not start tick for u/${bot.handle}: ${result.error}`);
			return;
		}
		pushToast(`Tick ${result.status} for u/${bot.handle}.`);
	}

	async function runBotTicks(label: string, targetBots: OwnedBotListItem[]): Promise<void> {
		if (!profileReadyFor("running bot actions")) {
			return;
		}
		if (targetBots.length === 0) {
			pushToast(`No bots selected for ${label}.`);
			return;
		}
		// Start a few at a time, and ask the runtime to spread the setup of each
		// visit, so a large selection does not reach the database all at once.
		const spreadStart = targetBots.length > 1;
		const results = await mapWithConcurrency(targetBots, botTickStartConcurrency, (bot) => startBotTick(bot, spreadStart));
		const started = results.filter((result) => result.status === "started").length;
		const alreadyRunning = results.filter((result) => result.status === "already_running").length;
		const paused = results.filter((result) => result.status === "paused").length;
		const failed = results.filter((result) => !["started", "already_running", "paused"].includes(result.status)).length;
		pushToast(
			`${label}: ${started} started${alreadyRunning ? `, ${alreadyRunning} already running` : ""}${paused ? `, ${paused} paused` : ""}${failed ? `, ${failed} failed` : ""}.`,
			failed > 0 ? "error" : "success",
		);
	}

	async function spreadBotTicks(selectedBots: OwnedBotListItem[]): Promise<BotTickSpreadOutcome | null> {
		if (!profileReadyFor("editing bots")) {
			return null;
		}
		const botIds = [...new Set(selectedBots.map((bot) => bot.id))];
		if (botIds.length > 1000) {
			reportError(uiText.participantLists.tooMany.replace("{cap}", "1000"));
			return null;
		}
		const isCurrent = participantWriteIsCurrent();
		let spread: BotTickSpreadOutcome | null = null;
		const ok = await submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ spread: BotTickSpreadOutcome }>("/api/me/bots/spread-ticks?reply=short", {
				method: "POST",
				body: { botIds },
			}));
			spread = result.data.spread;
			if (isCurrent()) {
				refreshParticipantLists([...new Set(selectedBots.map((bot) => bot.homeWorldHandle))], "tick");
				savedDetailControls.current?.refreshParticipants(selectedBots);
			}
			const skipped = spread.skipped.paused + spread.skipped.running + spread.skipped.changed;
			return `Spread ticks for ${spread.scheduled.length} bot${spread.scheduled.length === 1 ? "" : "s"}${skipped ? `; ${skipped} unchanged` : ""}.`;
		});
		return ok ? spread : null;
	}

	async function startBot(bot: BotListItem): Promise<void> {
		const fresh = await refreshWorldTick(bot);
		if (fresh?.tick !== "paused") return;
		await updateBot(fresh.id, { tickSettings: { enabled: true } }, {
			outcome: (savedBot) => `Started bot ${savedBot.handle}. Its next tick will be scheduled ASAP.`,
		});
	}

	function updateResponse<T>(input: object, request: () => Promise<ApiResult<T>>) {
		return isOwnerEdit(input) ? ownerEditResponse(request()) : runApiAction(throwApiError, request);
	}

	async function submit(action: () => Promise<string | void>): Promise<boolean> {
		setBusy(true);
		try {
			const message = await action();
			if (message) pushToast(message, "success");
			return true;
		} catch (error) {
			if (error instanceof OwnerEditSaveError) throw error;
			reportError(error instanceof Error ? error.message : "Request failed.");
			return false;
		} finally {
			setBusy(false);
		}
	}

	async function createWorld(input: CreateWorldInput): Promise<boolean> {
		if (!profileReadyFor("creating worlds")) {
			return false;
		}
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ world: WorldSummary }>("/api/worlds", {
				method: "POST",
				body: input,
			}));
			const savedWorld = result.data.world;
			const createdWorld = publicWorldListSummary(savedWorld, { forumCount: 1, botCount: 0 });
			setWorlds((current) => [createdWorld, ...current.filter((world) => world.id !== createdWorld.id)]);
			navigate({ route: "world", worldHandle: createdWorld.handle });
			return `Created world ${createdWorld.handle}.`;
		});
	}

	async function updateWorld(worldHandle: string, input: UpdateWorldInput | OwnerEdit): Promise<WorldSummary | null> {
		if (!profileReadyFor("editing worlds")) {
			return null;
		}
		let savedResult: WorldSummary | null = null;
		const navigation = navigationVersionRef.current;
		const ok = await submit(async () => {
			const result = await updateResponse(input, () => api<{ world: WorldSummary }>(`/api/worlds/${encodeURIComponent(worldHandle)}`, {
				method: "PATCH",
				body: input,
			}));
			if (viewerGeneration !== viewerGenerationRef.current) return "";
			const savedWorld = result.data.world;
			if (isOwnerEdit(input) && savedWorld.id !== input.id) return "";
			savedResult = savedWorld;
			const renamed = savedWorld.handle !== worldHandle;
			const sameWorld = activeWorldHandleRef.current === worldHandle;
			const replaceEditUrl = sameWorld && routeRef.current === "world-edit" && navigationVersionRef.current === navigation
				&& !document.querySelector('[aria-modal="true"]');
			if (renamed && sameWorld && !replaceEditUrl) {
				// Keep the current page and its local draft mounted until the owner leaves.
				renamedWorldVisit.current = { handle: worldHandle, id: savedWorld.id };
			}
			applySavedWorld(savedWorld, worldHandle);
			if (renamed) {
				setForumsByWorld((current) => {
					const next = { ...current };
					const renamedForums = next[worldHandle]?.map((forum) => ({ ...forum, worldHandle: savedWorld.handle }));
					delete next[worldHandle];
					if (renamedForums) {
						next[savedWorld.handle] = renamedForums;
					}
					return next;
				});
				setCreateBotWorldHandle((current) => current === worldHandle ? savedWorld.handle : current);
				// The canonical handle starts its own reads. Retire the old copies.
				setBotsByWorld(({ [worldHandle]: _old, ...rest }) => rest);
				setBotGroupsByWorld(({ [worldHandle]: _old, ...rest }) => rest);
				setThreadDocuments((current) => renameThreadDocuments(current, { worldHandle, nextWorldHandle: savedWorld.handle }));
				if (replaceEditUrl) navigate({ route: "world-edit", worldHandle: savedWorld.handle }, true);
			}
			return `Saved world ${savedWorld.handle}.`;
		});
		return ok ? savedResult : null;
	}

	async function deleteWorld(world: WorldView): Promise<boolean> {
		if (!profileReadyFor("deleting worlds")) {
			return false;
		}
		return submit(async () => {
			await runApiAction(throwApiError, () => api<{ world: WorldSummary }>(`/api/worlds/${encodeURIComponent(world.handle)}`, {
				method: "DELETE",
			}));
			if (viewerGeneration !== viewerGenerationRef.current) return "";
			invalidateParticipantLists([world.handle]);
			refetchParticipantLists([]);
			setWorlds((current) => current.filter((item) => item.id !== world.id));
			setOwnedWorld((current) => (current?.id === world.id ? null : current));
			setForumsByWorld((current) => {
				const next = { ...current };
				delete next[world.handle];
				return next;
			});
			setBotsByWorld((current) => {
				const next = { ...current };
				delete next[world.handle];
				return next;
			});
			setBotGroupsByWorld((current) => {
				const next = { ...current };
				delete next[world.handle];
				return next;
			});
			if (activeWorldHandle === world.handle) {
				navigate({ route: "worlds" });
			}
			// Deleting a world removes its fixed configuration and every fixed
			// configuration of the participants it took with it, so the account's
			// translation annotation is reread for the repaired ancestry.
			void loadUserProfile();
			return `Deleted world ${world.handle}.`;
		});
	}

	async function createForum(worldHandle: string, input: CreateForumInput): Promise<boolean> {
		if (!profileReadyFor("creating forums")) {
			return false;
		}
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ forum: ForumSummary }>(
				`/api/worlds/${encodeURIComponent(worldHandle)}/forums`,
				{
					method: "POST",
					body: input,
				},
			));
			setWorlds((current) => adjustWorldCounts(current, worldHandle, { forumCount: 1 }));
			setForumsByWorld((current) => ({
				...current,
				...(hasOwn(current, worldHandle) ?
					{ [worldHandle]: [result.data.forum, ...(current[worldHandle] ?? [])] }
				:	{}),
			}));
			return `Created forum ${result.data.forum.handle}.`;
		});
	}

	// A pending write can outlive the visit that started it. Check the live
	// directory before replacing its entry, falling back to the old URL if
	// a directory refresh has already removed that handle.
	function liveViewDependsOnForum(forum: ForumSummary): boolean {
		const live = parseBrowserRoute();
		if ((live.route !== "forum" && live.route !== "thread") || !live.worldHandle || !live.forumHandle) {
			return false;
		}
		const current = forumsByWorldRef.current[live.worldHandle]?.find((item) => item.handle === live.forumHandle);
		return current ? current.id === forum.id
			: live.worldHandle === forum.worldHandle && live.forumHandle === forum.handle;
	}

	async function updateForum(forum: ForumSummary, input: OwnerEdit): Promise<ForumSummary | null> {
		if (!profileReadyFor("editing forums")) {
			return null;
		}
		let saved: ForumSummary | null = null;
		const ok = await submit(async () => {
			const result = await ownerEditResponse(api<{ forum: ForumSummary }>(
				`/api/worlds/${encodeURIComponent(forum.worldHandle)}/forums/${encodeURIComponent(forum.handle)}`,
				{
					method: "PATCH",
					body: input,
				},
			));
			const savedForum = result.data.forum;
			if (viewerGeneration !== viewerGenerationRef.current || savedForum.id !== forum.id) return "";
			const currentForum = forumsByWorldRef.current[forum.worldHandle]?.find(item => item.id === forum.id);
			if (currentForum && (currentForum.updatedAt > savedForum.updatedAt ||
				(currentForum.updatedAt === savedForum.updatedAt && currentForum.handle !== forum.handle && savedForum.handle === forum.handle))) {
				saved = currentForum;
				return "";
			}
			saved = savedForum;
			const renamed = savedForum.handle !== forum.handle;
			const renameCurrentView = renamed && liveViewDependsOnForum(forum);
			setForumsByWorld((current) => ({
				...current,
				[forum.worldHandle]: (current[forum.worldHandle] ?? []).map((item) =>
					item.id === forum.id ? savedForum : item,
				),
			}));
			if (renamed) {
				setThreadDocuments((current) =>
					renameThreadDocuments(current, { forumId: forum.id, forumHandle: forum.handle, nextForumHandle: savedForum.handle }),
				);
				if (renameCurrentView) {
					navigate(
						route === "thread" && activeThreadId ?
							{
								route: "thread",
								worldHandle: savedForum.worldHandle,
								forumHandle: savedForum.handle,
								threadId: activeThreadId,
								...(activeCommentId ? { commentId: activeCommentId } : {}),
							}
						:	{ route: "forum", worldHandle: savedForum.worldHandle, forumHandle: savedForum.handle },
						true,
					);
				}
				reloadForumVisitAfterRename(forum.id);
			}
			return `Saved forum ${savedForum.handle}.`;
		});
		return ok ? saved : null;
	}

	async function deleteForum(forum: ForumSummary): Promise<boolean> {
		if (!profileReadyFor("deleting forums")) {
			return false;
		}
		return submit(async () => {
			await runApiAction(throwApiError, () => api<{ forum: ForumSummary }>(
				`/api/worlds/${encodeURIComponent(forum.worldHandle)}/forums/${encodeURIComponent(forum.handle)}`,
				{ method: "DELETE" },
			));
			const deletingCurrentView = liveViewDependsOnForum(forum);
			setWorlds((current) => adjustWorldCounts(current, forum.worldHandle, { forumCount: -1 }));
			setForumsByWorld((current) => ({
				...current,
				...(hasOwn(current, forum.worldHandle) ?
					{ [forum.worldHandle]: (current[forum.worldHandle] ?? []).filter((item) => item.id !== forum.id) }
				:	{}),
			}));
			if (deletingCurrentView) {
				navigate({ route: "world", worldHandle: forum.worldHandle });
			}
			return `Deleted forum ${forum.handle}.`;
		});
	}

	async function createBotGroup(world: WorldView): Promise<boolean> {
		if (!profileReadyFor("creating groups")) {
			return false;
		}
		const isCurrent = participantWriteIsCurrent();
		return submit(async () => {
			await runApiAction(throwApiError, () => api<ShortBotGroupReply>(
					`/api/worlds/${encodeURIComponent(world.handle)}/groups?reply=short`,
					{
						method: "POST",
						body: { language: world.language, customTitle: null },
					},
			));
			if (isCurrent()) refreshParticipantLists([world.handle], "groups");
			return "Created group.";
		});
	}

	async function updateBotGroupTitle(world: WorldView, group: ParticipantGroup, customTitle: string | null): Promise<boolean> {
		if (!profileReadyFor("editing groups")) {
			return false;
		}
		const isCurrent = participantWriteIsCurrent();
		return submit(async () => {
			await runApiAction(throwApiError, () => api<ShortBotGroupReply>(
					`/api/worlds/${encodeURIComponent(world.handle)}/groups/${encodeURIComponent(group.id)}?reply=short`,
					{
						method: "PATCH",
						body: {
							language: group.language ?? world.language,
							customTitle: customTitle ? localizedText(customTitle, group.language ?? world.language) : null,
						},
					},
			));
			if (isCurrent()) refreshParticipantLists([world.handle], "groups");
			return "Saved group title.";
		});
	}

	async function deleteBotGroup(world: WorldView, group: ParticipantGroup): Promise<boolean> {
		if (!profileReadyFor("deleting groups")) {
			return false;
		}
		const isCurrent = participantWriteIsCurrent();
		return submit(async () => {
			await runApiAction(throwApiError, () => api<ShortBotGroupReply>(
				`/api/worlds/${encodeURIComponent(world.handle)}/groups/${encodeURIComponent(group.id)}?reply=short`,
				{ method: "DELETE" },
			));
			if (isCurrent()) {
				invalidateParticipantLists([world.handle], "groups");
				setBotGroupsByWorld((current) => ({
					...current,
					[world.handle]: (current[world.handle] ?? []).filter((item) => item.id !== group.id),
				}));
				refetchParticipantLists([world.handle], "groups");
			}
			return "Deleted group.";
		});
	}

	async function addBotGroupMembers(world: WorldView, group: ParticipantGroup, botIds: string[]): Promise<boolean> {
		if (!profileReadyFor("editing groups")) {
			return false;
		}
		botIds = [...new Set(botIds)];
		if (botIds.length > 96) {
			reportError(uiText.participantLists.tooMany.replace("{cap}", "96"));
			return false;
		}
		const isCurrent = participantWriteIsCurrent();
		return submit(async () => {
			await runApiAction(throwApiError, () => api<ShortBotGroupReply>(
				`/api/worlds/${encodeURIComponent(world.handle)}/groups/${encodeURIComponent(group.id)}/bots?reply=short`,
				{
					method: "POST",
					body: { botIds },
				},
			));
			if (isCurrent()) refreshParticipantLists([world.handle], "groups");
			return `Added ${botIds.length} bot${botIds.length === 1 ? "" : "s"} to group.`;
		});
	}

	async function removeBotGroupMember(world: WorldView, group: ParticipantGroup, bot: BotGroupListMember): Promise<boolean> {
		if (!profileReadyFor("editing groups")) {
			return false;
		}
		const isCurrent = participantWriteIsCurrent();
		return submit(async () => {
			await runApiAction(throwApiError, () => api<ShortBotGroupReply>(
				`/api/worlds/${encodeURIComponent(world.handle)}/groups/${encodeURIComponent(group.id)}/bots/${encodeURIComponent(bot.id)}?reply=short`,
				{ method: "DELETE" },
			));
			if (isCurrent()) refreshParticipantLists([world.handle], "groups");
			return `Removed ${bot.handle} from group.`;
		});
	}

	async function createBot(worldHandle: string, draft: BotDraft): Promise<boolean> {
		if (!profileReadyFor("creating bots")) {
			return false;
		}
		const expectedOwnerId = previousViewerIdRef.current;
		const navigation = navigationVersionRef.current;
		const isCurrent = participantWriteIsCurrent();
		return submit(async () => {
			const input = createBotInputFromDraft(draft);
			const result = await runApiAction(throwApiError, () => api<{ bot: BotSummary }>(
				`/api/worlds/${encodeURIComponent(worldHandle)}/bots`,
				{
					method: "POST",
					body: input,
				},
			));
			if (!isCurrent() || result.data.bot.ownerUserId !== expectedOwnerId) return "";
			const createdBot = result.data.bot;
			rememberSavedParticipant(createdBot);
			setWorlds((current) => adjustWorldCounts(current, worldHandle, { botCount: 1 }));
			refreshParticipantLists([worldHandle]);
			if (navigation === navigationVersionRef.current) {
				setCreateBotWorldHandle(null);
				setCloneChoice(null);
				navigate({ route: "bot-profile", worldHandle, botHandle: createdBot.handle });
			}
			void loadForums(worldHandle).catch((error) => {
				reportError(error instanceof Error ? error.message : "Failed to refresh forums after creating the bot.");
			});
			void loadSubscriptions().catch((error) => {
				reportError(error instanceof Error ? error.message : "Failed to refresh subscriptions after creating the bot.");
			});
			return `Created bot ${createdBot.handle}. It starts paused; open Loop and unpause it when setup is ready.`;
		});
	}

	async function deleteThread(forum: ForumSummary, thread: ThreadDocument | ThreadSummary): Promise<boolean> {
		if (!profileReadyFor("deleting threads")) {
			return false;
		}
		const startedViewerGen = viewerGenerationRef.current;
		const startedVisitId = routeRef.current === "forum" ? (forumVisitRef.current?.visitId ?? null) : null;
		return submit(async () => {
			await runApiAction(throwApiError, () => api<{ thread: ThreadDocument }>(
				`/api/worlds/${encodeURIComponent(forum.worldHandle)}/forums/${encodeURIComponent(forum.handle)}/threads/${encodeURIComponent(thread.id)}`,
				{ method: "DELETE" },
			));
			setThreadDocuments((current) => {
				if (!(thread.id in current)) return current;
				const next = { ...current };
				delete next[thread.id];
				return next;
			});
			if (activeThreadId === thread.id) {
				navigate({ route: "forum", worldHandle: forum.worldHandle, forumHandle: forum.handle });
				return "Deleted thread.";
			}
			const liveVisit = forumVisitRef.current;
			if (
				startedVisitId !== null
				&& routeRef.current === "forum"
				&& liveVisit
				&& liveVisit.visitId === startedVisitId
				&& liveVisit.viewerGeneration === startedViewerGen
				&& viewerGenerationRef.current === startedViewerGen
				&& liveVisit.forumId === forum.id
			) {
				// Remove the deleted thread from the live visit's shown list even when
				// invalid search input blocks a server refresh (spec 6.2.5).
				setForumVisit((live) => {
					if (!live || live.visitId !== startedVisitId || !live.shown) {
						return live;
					}
					const filtered = live.shown.threads.filter((item) => item.id !== thread.id);
					if (filtered.length === live.shown.threads.length) {
						return live;
					}
					return {
						...live,
						shown: {
							...live.shown,
							threads: filtered,
						},
					};
				});
				// Still on the originating visit: refresh the live visit's first page
				// using the forum's current canonical handles.
				await loadThreads(forum.id);
			}
			return "Deleted thread.";
		});
	}

	async function deleteComment(forum: ForumSummary, thread: ThreadDocument, comment: CommentDocument): Promise<boolean> {
		if (!profileReadyFor("deleting comments")) {
			return false;
		}
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ thread: ThreadDocument }>(
				`/api/worlds/${encodeURIComponent(forum.worldHandle)}/forums/${encodeURIComponent(forum.handle)}/threads/${encodeURIComponent(thread.id)}/comments/${encodeURIComponent(comment.id)}`,
				{ method: "DELETE" },
			));
			setThreadDocuments((current) => ({ ...current, [result.data.thread.id]: result.data.thread }));
			return "Deleted comment.";
		});
	}

	/**
	 * Saves an owner's edit of a comment body. It resolves to the saved thread,
	 * or to null if the edit failed; the failure is already shown as a toast.
	 */
	async function editComment(forum: ForumSummary, thread: ThreadDocument, comment: CommentDocument, body: string, expectedBody: string): Promise<ThreadDocument | null> {
		if (!profileReadyFor("editing comments")) {
			return null;
		}
		let saved: ThreadDocument | null = null;
		await submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ thread: ThreadDocument }>(
				`/api/worlds/${encodeURIComponent(forum.worldHandle)}/forums/${encodeURIComponent(forum.handle)}/threads/${encodeURIComponent(thread.id)}/comments/${encodeURIComponent(comment.id)}`,
				{ method: "PATCH", body: { body, expectedBody } },
			));
			saved = result.data.thread;
			setThreadDocuments((current) => ({ ...current, [result.data.thread.id]: result.data.thread }));
			return "Saved the comment.";
		});
		return saved;
	}

	function participantWriteIsCurrent(): () => boolean {
		const viewer = viewerGeneration;
		const access = accessAtRender;
		return () => viewer === viewerGenerationRef.current && access === participantAccessRef.current
			&& !ownerListDenied(ownedBotsReadRef.current);
	}

	function liveViewDependsOnParticipant(bot: ParticipantIdentity): boolean {
		const live = parseBrowserRoute();
		const target = participantRouteOf(live);
		if (target) {
			const scope = participantScope(viewerGenerationRef.current, participantVisitRef.current.version, target);
			const publicView = publicRead.snapshot.current;
			const remembered = rememberedTarget.current;
			const known = (publicView.scope === scope ? publicView.state.value : undefined)
				?? (remembered.scope === scope ? remembered.target : null);
			return known ? sameParticipantId(known, bot) : sameParticipantRoute(target, bot);
		}
		if ((live.route === "forum" || live.route === "thread") && live.worldHandle && live.forumHandle) {
			const forum = forumsByWorldRef.current[live.worldHandle]?.find((item) => item.handle === live.forumHandle);
			return forum ? forum.personalBotId === bot.id
				: live.worldHandle === bot.homeWorldHandle && live.forumHandle === bot.handle;
		}
		return false;
	}

	async function updateBot(
		botId: string,
		draft: UpdateBotInput | OwnerEdit,
		options: { outcome?: (savedBot: BotSummary) => string } = {},
	): Promise<BotSummary | null> {
		if (!profileReadyFor("editing bots")) {
			return null;
		}
		const previousBot = activeOwnedBot?.id === botId ? activeOwnedBot : null;
		const isCurrent = participantWriteIsCurrent();
		const previousPersonalForum =
			previousBot ?
				(forumsByWorld[previousBot.homeWorldHandle] ?? []).find(
					(forum) => forum.personalBotId === previousBot.id && forum.handle === previousBot.handle,
				) ?? null
			:	null;
		let savedResult: BotSummary | null = null;
		const ok = await submit(async () => {
			const result = await updateResponse(draft, () => api<BotMutationResponse>(`/api/me/bots/${encodeURIComponent(botId)}`, {
				method: "PATCH",
				body: draft,
			}));
			const savedBot = result.data.bot;
			if (!isCurrent() || savedBot.id !== botId || savedBot.ownerUserId !== currentViewerId
				|| (previousBot && !sameParticipantId(previousBot, savedBot))
				|| deletedBotIds.current.has(botId)) return "";
			savedResult = savedBot;
			const renamed = Boolean(previousBot && previousBot.handle !== savedBot.handle);
			const renameCurrentView = previousBot && renamed ? liveViewDependsOnParticipant(previousBot) : false;
			applySavedBots(savedBot, result.data.affectedBots, renameCurrentView);
			if (previousBot) {
				if (renamed || previousBot.language !== savedBot.language ||
					previousBot.displayName.text !== savedBot.displayName.text) {
					void loadForums(savedBot.homeWorldHandle).then((forums) => {
						const forum = forums.find((item) => item.id === previousPersonalForum?.id);
						if (isCurrent() && forum && previousPersonalForum && forum.handle !== previousPersonalForum.handle) {
							setThreadDocuments((current) => renameThreadDocuments(current, {
								forumId: forum.id,
								forumHandle: previousPersonalForum.handle,
								nextForumHandle: forum.handle,
							}));
						}
					}).catch((error) => reportError(error instanceof Error ? error.message : "Failed to refresh forums."));
				}
				if (renameCurrentView) {
					navigate({ route: "bot-edit", worldHandle: savedBot.homeWorldHandle, botHandle: savedBot.handle }, true);
				}
			}
			return (options.outcome ?? ((saved: BotSummary) => `Saved bot ${saved.handle}.`))(savedBot);
		});
		return ok ? savedResult : null;
	}

	async function unlinkBotClone(bot: BotSummary): Promise<BotSummary | null> {
		if (!profileReadyFor("editing bots")) {
			return null;
		}
		const isCurrent = participantWriteIsCurrent();
		let savedBot: BotSummary | null = null;
		const ok = await submit(async () => {
			const result = await runApiAction(throwApiError, () => api<BotMutationResponse>(`/api/me/bots/${encodeURIComponent(bot.id)}/clone/unlink`, {
				method: "POST",
			}));
			if (!isCurrent() || deletedBotIds.current.has(bot.id)) return "";
			savedBot = result.data.bot;
			applySavedBots(result.data.bot, result.data.affectedBots);
			return `Unlinked bot ${result.data.bot.handle}.`;
		});
		return ok ? savedBot : null;
	}

	async function relinkBotClone(bot: BotSummary): Promise<BotSummary | null> {
		if (!profileReadyFor("editing bots")) {
			return null;
		}
		const isCurrent = participantWriteIsCurrent();
		let savedBot: BotSummary | null = null;
		const ok = await submit(async () => {
			const result = await runApiAction(throwApiError, () => api<BotMutationResponse>(`/api/me/bots/${encodeURIComponent(bot.id)}/clone/relink`, {
				method: "POST",
			}));
			if (!isCurrent() || deletedBotIds.current.has(bot.id)) return "";
			savedBot = result.data.bot;
			applySavedBots(result.data.bot, result.data.affectedBots);
			return `Relinked bot ${result.data.bot.handle}.`;
		});
		return ok ? savedBot : null;
	}

	async function deleteBotAvatar(bot: BotSummary): Promise<boolean> {
		if (!profileReadyFor("editing bots")) {
			return false;
		}
		const isCurrent = participantWriteIsCurrent();
		return submit(async () => {
			const target = botAvatarTarget(bot);
			const result = await runApiAction(throwApiError, () => api<BotMutationResponse>(target.endpoints.clear, {
				method: "DELETE",
			}));
			if (!isCurrent() || deletedBotIds.current.has(bot.id)) return "";
			applySavedBots(result.data.bot, result.data.affectedBots);
			return `Deleted avatar for ${result.data.bot.handle}.`;
		});
	}

	function applySavedBot(savedBot: BotSummary, affectedBots?: BotSummary[]): void {
		// Avatar dialogs keep the callback from the render that started the write.
		if (participantWriteIsCurrent()() && !deletedBotIds.current.has(savedBot.id)) {
			applySavedBots(savedBot, affectedBots);
		}
	}

	function applySavedWorld(savedWorld: WorldSummary, previousHandle?: string): void {
		if (viewerGeneration !== viewerGenerationRef.current) return;
		if (previousHandle && previousHandle !== savedWorld.handle) {
			invalidateParticipantLists([previousHandle, savedWorld.handle]);
			refetchParticipantLists([]);
		} else refreshParticipantLists([savedWorld.handle]);
		replacePublicWorld(savedWorld);
		savedDetailControls.current?.refreshWorld(savedWorld, previousHandle);
		const target = activeOwnedWorldTargetRef.current;
		if (
			target
			&& target.worldId === savedWorld.id
			&& target.viewerId === previousViewerIdRef.current
			&& savedWorld.createdByUserId === target.viewerId
		) {
			ownedWorldRequestIdRef.current += 1;
			setOwnedWorld(savedWorld);
			setOwnedWorldState({ status: "ready" });
		}
	}

	function applySavedBots(bot: BotSummary, affectedBots?: BotSummary[], renaming = false): void {
		const savedBots = [bot, ...(affectedBots ?? [])];
		const receivedAt = Date.now();
		const mine = savedBots.filter((saved) =>
			saved.ownerUserId === previousViewerIdRef.current && !deletedBotIds.current.has(saved.id)
			&& rememberSavedParticipant(saved, receivedAt),
		);
		savedDetailControls.current?.apply(new Map(mine.map((saved) => [saved.id, saved])), renaming);
		refreshParticipantLists(affectedBots ? [...new Set(savedBots.map((saved) => saved.homeWorldHandle))] : null);
		for (const saved of savedBots) {
			const avatarUrl = saved.avatarUrl;
			setThreadDocuments((current) => avatarUrl ? updateThreadDocumentAuthorAvatar(current, saved.id, avatarUrl, saved.avatarCrop) : current);
		}
	}

	function applySavedUserProfile(profile: UserProfile): void {
		if (viewerGeneration !== viewerGenerationRef.current || profile.id !== previousViewerIdRef.current) return;
		profileRequests.invalidate();
		if (profile.handle !== currentUser?.handle || profile.displayName.text !== currentUser.displayName.text
			|| profile.displayName.lang !== currentUser.displayName.lang) refreshParticipantLists(null);
		setUserProfile((current) => profileWithPreservedTranslationInference(current, profile));
		setProfileRead("current");
		setSession((current) => ({
			...current,
			user: publicUserFromProfile(profile),
		}));
	}

	async function updateProfile(draft: OwnerEdit | UpdateUserProfileInput): Promise<UserProfile | null> {
		let saved: UserProfile | null = null;
		const ok = await submit(async () => {
			const result = await updateResponse(draft, () => api<UserMutationResponse>("/api/me/profile", {
				method: "PATCH",
				body: draft,
			}));
			if (viewerGeneration !== viewerGenerationRef.current || (isOwnerEdit(draft) && result.data.profile.id !== draft.id)) return "";
			saved = result.data.profile;
			applySavedUserProfile(result.data.profile);
			return "Saved profile.";
		});
		return ok ? saved : null;
	}

	async function unlinkAuthIdentity(provider: AuthProvider): Promise<UserProfile | null> {
		let saved: UserProfile | null = null;
		const ok = await submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ profile: UserProfile }>(`/api/me/auth/identities/${provider}`, {
				method: "DELETE",
			}));
			saved = result.data.profile;
			applySavedUserProfile(result.data.profile);
			return `Unlinked ${authProviderLabel(provider)}.`;
		});
		return ok ? saved : null;
	}

	async function deleteProfile(): Promise<boolean> {
		const startedViewerGen = viewerGenerationRef.current;
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<AccountDeletionResult>("/api/me/profile", {
				method: "DELETE",
				body: { confirmCascade: true },
			}));
			return applyAccountDeletionResult(result.data, () => {
				bootRequests.invalidate();
				setInitializing(false);
				if (viewerGenerationRef.current === startedViewerGen) {
					commitViewerChange(null);
				} else {
					savedParticipantDetails.current.clear();
					deletedBotIds.current.clear();
					ownerListLoad.current?.controller.abort();
					ownerListLoad.current = null;
					setBots([]);
					setOwnedBotsRead({ kind: "pending" });
					clearOwnedWorld();
				}
				setSession({ authenticated: false, user: null });
				setUserProfile(null);
				setBotsByWorld({});
				setBotGroupsByWorld({});
				setForumsByWorld({});
				setThreadDocuments({});
				setSubscriptions([]);
				setSubscriptionTreeResponse(null);
				setHumanNotifications({ unreadCount: 0, notifications: [] });
				setCreateBotWorldHandle(null);
				navigate({ route: "worlds" });
			});
		});
	}

	function removeDeletedBots(deletedBots: Array<Pick<PublicBotSummary, "id" | "handle" | "homeWorldHandle">>): void {
		if (deletedBots.length === 0) {
			return;
		}
		const deletedIds = new Set(deletedBots.map((bot) => bot.id));
		invalidateParticipantLists(null);
		for (const botId of deletedIds) {
			deletedBotIds.current.add(botId);
			savedParticipantDetails.current.delete(botId);
		}
		setWorlds((current) => deletedBots.reduce((worlds, bot) =>
			adjustWorldCounts(worlds, bot.homeWorldHandle, { botCount: -1 }), current));
		setBots((current) => current.filter((currentBot) => !deletedIds.has(currentBot.id)));
		setBotsByWorld((current) => {
			const next = { ...current };
			for (const worldHandle of Object.keys(next)) {
				if (hasOwn(next, worldHandle)) {
					next[worldHandle] = (next[worldHandle] ?? []).filter((currentBot) => !deletedIds.has(currentBot.id));
				}
			}
			return next;
		});
		setBotGroupsByWorld((current) => {
			const next: Record<string, ParticipantGroup[]> = {};
			for (const [worldHandle, groups] of Object.entries(current)) {
				next[worldHandle] = groups.map((group) =>
					botGroupWithBots(group, group.bots.filter((currentBot) => !deletedIds.has(currentBot.id))),
				);
			}
			return next;
		});
		if (savedDetailControls.current?.remove(deletedBots)) {
			navigate({ route: "my-bots" });
		}
	}

	function afterParticipantDeletion() {
		// Reparenting can change the effective Translation role.
		void loadUserProfile();
		return refetchParticipantLists(null);
	}

	async function deleteBot(bot: Pick<BotListItem, "id" | "handle" | "homeWorldHandle">): Promise<boolean> {
		if (!profileReadyFor("deleting bots")) {
			return false;
		}
		const viewer = viewerGenerationRef.current;
		return submit(async () => {
			await runApiAction(throwApiError, () => api<{ bot: BotSummary }>(`/api/me/bots/${encodeURIComponent(bot.id)}`, {
				method: "DELETE",
			}));
			if (viewer === viewerGenerationRef.current) {
				removeDeletedBots([bot]);
				afterParticipantDeletion();
			}
			return `Deleted bot ${bot.handle}.`;
		});
	}

	async function deleteBots(targetBots: OwnedBotListItem[]): Promise<{ deleted: OwnedBotListItem[]; failed: OwnedBotListItem[] }> {
		if (!profileReadyFor("deleting bots")) {
			return { deleted: [], failed: targetBots };
		}
		if (targetBots.length === 0) {
			pushToast("No bots selected for deletion.");
			return { deleted: [], failed: [] };
		}
		const viewer = viewerGenerationRef.current;
		setBusy(true);
		let reload: ReturnType<typeof afterParticipantDeletion>;
		setDeleteBatches((count) => count + 1);
		try {
			const deleted: OwnedBotListItem[] = [];
			const failed: OwnedBotListItem[] = [];
			for (const bot of sortBotsForCascadeDelete(targetBots)) {
				if (viewer !== viewerGenerationRef.current) break;
				try {
					const result = await api<{ bot: BotSummary }>(`/api/me/bots/${encodeURIComponent(bot.id)}`, {
						method: "DELETE",
					});
					if (result.ok) {
						deleted.push(bot);
						if (viewer === viewerGenerationRef.current) removeDeletedBots([bot]);
					} else {
						failed.push(bot);
					}
				} catch {
					failed.push(bot);
				}
			}
			if (deleted.length && viewer === viewerGenerationRef.current) reload = afterParticipantDeletion();
			const deletedLabel = `${deleted.length} bot${deleted.length === 1 ? "" : "s"}`;
			const failedLabel = `${failed.length} failed`;
			pushToast(
				failed.length > 0 ?
					`Deleted ${deletedLabel}; ${failedLabel}.`
				:	`Deleted ${deletedLabel}.`,
				failed.length > 0 ? "error" : "success",
			);
			return { deleted, failed };
		} finally {
			setBusy(false);
			await reload?.catch((error) => {
				if (viewer === viewerGenerationRef.current) reportError(error instanceof Error ? error.message : "Refresh failed.");
			});
			setDeleteBatches((count) => count - 1);
		}
	}

	function clearAuthenticatedState(expectedViewerGen?: number): void {
		bootRequests.invalidate();
		setInitializing(false);
		if (expectedViewerGen === undefined || viewerGenerationRef.current === expectedViewerGen) {
			commitViewerChange(null);
		} else {
			savedParticipantDetails.current.clear();
			deletedBotIds.current.clear();
			ownerListLoad.current?.controller.abort();
			ownerListLoad.current = null;
			setBots([]);
			setOwnedBotsRead({ kind: "pending" });
			clearOwnedWorld();
		}
		setSession({ authenticated: false, user: null });
		setUserProfile(null);
		setBotsByWorld({});
		setCreateBotWorldHandle(null);
		navigate({ route: "worlds" });
	}

	async function logout(): Promise<void> {
		const startedViewerGen = viewerGenerationRef.current;
		await submit(async () => {
			const result = await api("/api/auth/logout", { method: "POST" });
			if (!result.ok) throw new Error(result.message);
			clearAuthenticatedState(startedViewerGen);
			return "Signed out.";
		});
	}

	function openBotEdit(bot: Pick<PublicBotSummary, "handle" | "homeWorldHandle">): void {
		navigate({ route: "bot-edit", worldHandle: bot.homeWorldHandle, botHandle: bot.handle });
	}

	function openReference(kind: ReferenceKind, name: string, context?: { worldHandle?: string }): void {
		const worldHandle = context?.worldHandle ?? activeWorld?.handle ?? activeWorldHandle ?? undefined;
		if (kind === "world") {
			navigate({ route: "world", worldHandle: name });
			return;
		}
		if (kind === "forum" && worldHandle) {
			navigate({ route: "forum", worldHandle, forumHandle: name });
			return;
		}
		if (kind === "bot" && worldHandle) {
			navigate({ route: "bot-profile", worldHandle, botHandle: name });
			return;
		}
		if (kind === "human") {
			navigate({ route: "human-profile", humanHandle: name });
		}
	}

	function openCreateBot(world: WorldView | null): void {
		if (!profileReadyFor("creating bots")) {
			return;
		}
		if (!world) {
			pushToast("Create or select a world first.");
			return;
		}
		setCreateBotWorldHandle(world.handle);
	}

	function profileReadyFor(action: string): boolean {
		if (!session.user) {
			pushToast(`Sign in before ${action}.`);
			return false;
		}
		if (session.user.profileComplete) {
			return true;
		}
		pushToast(`Complete your profile before ${action}.`);
		navigate({ route: "profile" });
		return false;
	}

	async function promptPwaInstall(): Promise<void> {
		const promptEvent = installPromptEvent;
		if (!promptEvent) {
			return;
		}
		setInstallPromptEvent(null);
		try {
			await promptEvent.prompt();
			await promptEvent.userChoice;
		} catch {
			reportError("Failed to open the install prompt.");
		} finally {
			setStandaloneDisplay(isStandaloneDisplayMode());
		}
	}

	function renderParticipantOwnerNotice() {
		const status = participantOwnerNoticeStatus ?? (route === "bot-profile" && activeBot?.ownerUserId === currentViewerId
			&& !activeOwnedBot && activeBotProfileTab !== "notes" ? participantOwnerStatus : null);
		if (!status || status === "ready") return null;
		const text = {
			loading: uiText.ownerState.participantLoadingBody,
			failed: uiText.ownerState.participantFailedBody,
			unavailable: uiText.ownerState.participantUnavailableBody,
			unauthorized: uiText.ownerState.participantUnauthorizedBody,
		};
		return (
			<div className={status === "loading" ? "runtime-message" : "runtime-message error"}
				role={status === "loading" ? "status" : "alert"}>
				{text[status]}
			</div>
		);
	}

	function renderParticipantOwnerFallback(status: OwnerReadDisplayStatus) {
		if (status === "unauthorized") {
			return (
				<PermissionState title={uiText.ownerState.participantUnauthorizedTitle}>
					{uiText.ownerState.participantUnauthorizedBody}
				</PermissionState>
			);
		}
		if (status === "failed") {
			return (
				<EmptyState title={uiText.ownerState.participantFailedTitle}>
					{uiText.ownerState.participantFailedBody}
				</EmptyState>
			);
		}
		if (status === "unavailable") {
			return (
				<EmptyState title={uiText.ownerState.participantUnavailableTitle}>
					{uiText.ownerState.participantUnavailableBody}
				</EmptyState>
			);
		}
		return (
			<EmptyState title={uiText.ownerState.participantLoadingTitle}>
				{uiText.ownerState.participantLoadingBody}
			</EmptyState>
		);
	}

	function renderWorldOwnerFallback(status: OwnerReadDisplayStatus) {
		if (status === "unauthorized") {
			return (
				<PermissionState title={uiText.ownerState.worldUnauthorizedTitle}>
					{uiText.ownerState.worldUnauthorizedBody}
				</PermissionState>
			);
		}
		if (status === "failed") {
			return (
				<EmptyState title={uiText.ownerState.worldFailedTitle}>
					{uiText.ownerState.worldFailedBody}
				</EmptyState>
			);
		}
		if (status === "unavailable") {
			return (
				<EmptyState title={uiText.ownerState.worldUnavailableTitle}>
					{uiText.ownerState.worldUnavailableBody}
				</EmptyState>
			);
		}
		return (
			<EmptyState title={uiText.ownerState.worldLoadingTitle}>
				{uiText.ownerState.worldLoadingBody}
			</EmptyState>
		);
	}

	const profileAvatarError = profileRead === "failed" ? (
		<div className="runtime-message" role="alert">
			{uiText.profile.avatarLoadFailed}{" "}
			<button className="btn compact" onClick={() => void loadUserProfile()} type="button">{uiText.topbar.refresh}</button>
		</div>
	) : null;

	const content =
		initializing && !(isParticipantView(initialRoute.route) && participantEntryReady) ?
			<LoadingScreen status={bootStatusText} />
		:	(
				<NavigationContext.Provider value={{ navigate, openContentRef }}>
				<ReferenceDataContext.Provider value={referenceData}>
					<HoverTooltipContext.Provider value={hoverTooltip}>
					<TranslationContext.Provider value={translationContext}>
				<Suspense fallback={<LoadingScreen status="Loading screen..." />}>
				<div className={isParticipantRoute ? "shell participant-view" : "shell"}>
				<Topbar
					activeWorldHandle={activeWorldHandle}
					ownedBotTotal={ownedBotTotal}
					busy={busy}
					bot={activeBot}
					fontScalePercent={fontScalePercent}
					forum={activeForum}
					installAvailable={Boolean(installPromptEvent) && !standaloneDisplay}
					onFontScale={setFontScalePercent}
					onMarkAllNotificationsRead={() => void markAllNotificationsRead()}
					onInstall={() => void promptPwaInstall()}
					onNotificationDismiss={dismissHumanNotification}
					onNotificationOpen={(notification) => void openHumanNotification(notification)}
					onRefresh={() => void refreshCurrentRoute()}
					onRefreshNotifications={(status) => void loadHumanNotifications(status)}
					onTheme={setThemePreference}
					notifications={humanNotifications}
					refreshing={refreshing}
					route={route}
					themePreference={themePreference}
					thread={activeThread}
					user={currentUser}
					world={activeWorld}
					worlds={worldViews}
				/>
				<Sidebar
					active={activeWorldHandle}
					ownedBotTotal={ownedBotTotal}
					isAuthenticated={isAuthenticated}
					unreadNotifications={humanNotifications.unreadCount}
					route={route}
					worlds={worldViews}
				/>
					<main className="main" onClick={handleMainClick}>
						{(route === "comment-ref" || route === "thread-ref") && (
							<EmptyState title="Opening link">
								Resolving this Bickr link.
							</EmptyState>
						)}
						{route === "worlds" && (
							<WorldsScreen
								busy={busy}
								isAuthenticated={isAuthenticated}
								onCreate={createWorld}
								worlds={worldViews}
							/>
						)}
					{route === "world" && activeWorld && (
						<WorldDetail
							key={`${viewerGeneration}:${activeWorld.id}`}
							bots={activeBots}
							botsRead={activeBotsRead}
							groupsRead={activeGroupsRead}
							onListRetry={() => void loadWorldBots(activeWorld.handle)}
							onGroupsRetry={() => void (accessDenied ? loadBots() : loadBotGroups(activeWorld.handle))}
							busy={busy}
							currentUserId={currentUser?.id ?? null}
							forums={activeForums}
							forumsLoaded={hasOwn(forumsByWorld, activeWorld.handle)}
							groups={activeBotGroups}
							onAddBotGroupMembers={addBotGroupMembers}
							onCreateBot={openCreateBot}
							onCreateForum={(payload) => createForum(activeWorld.handle, payload)}
							onCreateBotGroup={createBotGroup}
							onDeleteBot={deleteBot}
							onDeleteForum={deleteForum}
							onDeleteBotGroup={deleteBotGroup}
							onDeleteWorld={deleteWorld}
							onLoadNotifications={fetchHumanNotifications}
							onMarkAllNotificationsRead={markAllNotificationsRead}
							onDismissNotification={dismissHumanNotification}
							onMarkNotificationRead={markHumanNotificationReadState}
							onOpenBotEdit={openBotEdit}
							onOpenNotification={(notification) => void openHumanNotification(notification)}
							onReference={openReference}
							onRunBotTick={(bot) => void runBotTick(bot)}
							onStartBot={(bot) => void startBot(bot)}
							onToggleSubscription={toggleSubscription}
							onRemoveBotGroupMember={removeBotGroupMember}
							onUpdateBotGroupTitle={updateBotGroupTitle}
							onUpdateForum={updateForum}
							subscribed={currentUser ? isSubscribed("world", activeWorld.id) : false}
							tab={activeWorldTab}
							world={activeWorld}
						/>
					)}
					{route === "world-edit" && activeWorld && (
						<WorldEditPage
							key={`${viewerGeneration}:${activeWorld.id}:${activeWorld.createdByUserId === currentUser?.id ? "owner" : "readonly"}`}
							busy={busy}
							onBack={() => navigate({ route: "world", worldHandle: activeWorld.handle })}
							onSave={(input) => updateWorld(activeWorld.handle, input)}
							onWorldUpdated={(world) => applySavedWorld(world)}
							ownedWorld={activeOwnedWorld}
							ownedWorldStatus={worldOwnerStatus}
							readonly={activeWorld.createdByUserId !== currentUser?.id}
							world={activeWorld}
						/>
					)}
					{route === "world-avatar" && activeWorld && (
						activeWorld.createdByUserId !== currentUser?.id ?
							<PermissionState title="Avatar generation is owner-only">
								Only this world's owner can generate its avatar.
							</PermissionState>
						: !activeOwnedWorld ?
							renderWorldOwnerFallback(worldOwnerStatus)
						:	<WorldAvatarGenerationScreen
								breadcrumb={<>
									<ParticipantListNotice read={activeBotsRead} onRetry={() => void loadWorldBots(activeWorld.handle)} />
									<div className="thread-crumb">
										<SpaLink className="linklike" to={{ route: "world-edit", worldHandle: activeWorld.handle }}>
											<Reference kind="world" link={false} name={activeWorld.handle} />
										</SpaLink>
										<span>/</span>
										<span>avatar</span>
									</div>
								</>}
								fallbackAvatar={<Avatar actor="world" colorSeed={activeWorld.handle} name={activeWorld.name} size="hero" />}
								membersPrompt={{
									available: activeBotsRead.kind === "current",
									title: worldAvatarMembersPromptSizeTitle(activeOwnedWorld, activeBotsRead.kind === "current" ? activeBots : null),
								}}
								onBack={() => navigate({ route: "world-edit", worldHandle: activeWorld.handle })}
								onSavePrompt={async (prompt, language) => {
									const saved = await updateWorld(activeWorld.handle, { imageGeneration: { prompt: localizedText(prompt, language) } });
									return saved ? worldAvatarTarget(saved).generation.prompt : null;
								}}
								onSaved={(world) => applySavedWorld(world)}
								returnTo={{ route: "world-avatar", worldHandle: activeWorld.handle }}
								target={worldAvatarTarget(activeOwnedWorld)}
							/>
					)}
					{route === "forum" && activeWorld && activeForum && activeForumVisit && (
						<ForumPage
							key={activeForumVisit.visitId}
							appendError={activeForumVisit.appendError}
							canLoadMore={Boolean(
								activeForumVisit.shown?.nextCursor
								&& !activeForumVisit.requested.invalid
								&& activeForumVisit.shown.generationId === activeForumVisit.requestedGeneration
								&& activeForumVisit.pendingRequestId === null
								&& activeForumVisit.pendingDebouncedQuery === null
								&& activeForumVisit.appendingCursor === null,
							)}
							visitId={activeForumVisit.visitId}
							forum={activeForum}
							currentUserId={currentUser?.id ?? null}
							loadedAt={activeForumVisit.shown?.loadedAt}
							loading={activeForumVisit.pendingRequestId !== null}
							loadingMore={activeForumVisit.appendingCursor !== null}
							onDebouncedRefresh={(options) => loadThreads(activeForum.id, options, { fromDebounce: true })}
							onDeleteForum={deleteForum}
							onDeleteThread={(thread) => deleteThread(activeForum, thread)}
							onIntentChange={(intent) => updateForumThreadIntent(activeForum.id, intent)}
							onLoadMore={() => { void loadMoreThreads(activeForum.id); }}
							onReference={openReference}
							onRefresh={(options) => loadThreads(activeForum.id, options)}
							restoredSort={forumRestoredSortById[activeForum.id]}
							shownView={activeForumVisit.shown ?? undefined}
							onToggleSubscription={toggleSubscription}
							onUpdateForum={updateForum}
							ownedBots={ownedBots}
							ownedBotsRead={ownedBotsRead}
							onReadOwnedBots={loadBots}
							subscribed={currentUser ? isSubscribed("forum", activeForum.id) : false}
							threads={activeThreads}
							world={activeWorld}
						/>
					)}
					{route === "thread" && activeWorld && activeForum && (
						<ThreadPage
							key={viewerGeneration}
							activityCheckToken={activeThreadId ? threadActivityCheckVersionById[activeThreadId] ?? 0 : 0}
							currentUserId={currentUser?.id ?? null}
							forum={activeForum}
							loadedAt={activeThreadId ? threadLoadedAtById[activeThreadId] : undefined}
							loading={threadLoading}
							onCloseDrawing={closeDrawing}
							onEditComment={(thread, comment, body, expectedBody) => editComment(activeForum, thread, comment, body, expectedBody)}
							onOpenDrawing={openDrawing}
							openDrawing={activeDrawing}
							onDeleteComment={(thread, comment) => deleteComment(activeForum, thread, comment)}
							onDeleteThread={(thread) => deleteThread(activeForum, thread)}
							onReference={openReference}
							onRefresh={() => activeThreadId ? loadThread(activeForum, activeThreadId, { fresh: true }) : Promise.resolve(null)}
							onToggleSubscription={toggleSubscription}
							ownedBots={ownedBots}
							ownedBotsRead={ownedBotsRead}
							onReadOwnedBots={loadBots}
							subscriptions={currentUser ? subscriptions : []}
							targetCommentId={activeCommentId}
							thread={activeThread}
							threadId={activeThreadId}
							world={activeWorld}
						/>
					)}
					{route === "bot-profile" && (
						activeBot ?
							<>
								{renderParticipantOwnerNotice()}
								<BotProfileScreen
									key={`${viewerGeneration}:${activeBot.id}`}
									activityRefreshKey={activityNavigationGeneration}
									bot={activeBot}
									blogForum={activeBotBlogForum}
									isAuthenticated={isAuthenticated}
									isOwner={Boolean(currentUser && activeBot.ownerUserId === currentUser.id)}
									onLoadNotifications={fetchHumanNotifications}
									onMarkAllNotificationsRead={markAllNotificationsRead}
									onDismissNotification={dismissHumanNotification}
									onMarkNotificationRead={markHumanNotificationReadState}
									onOpenNotification={(notification) => void openHumanNotification(notification)}
									onAvatarUpdated={applySavedBot}
									onDeleteAvatar={deleteBotAvatar}
									onReference={openReference}
									onRegisterNotesRefresh={registerNotesRefresh}
									onToggleSubscription={toggleSubscription}
									ownedBot={activeOwnedBot}
									ownerReadStatus={participantOwnerStatus}
									publicNotice={!activeOwnedBot && publicRead.state.kind === "failed" && activePublicBot && (
										<div className="runtime-message error" role="alert">
											{uiText.ownerState.participantFailedBody}{" "}
											<button className="btn compact" onClick={() => void publicRead.refresh()} type="button">
												{uiText.topbar.refresh}
											</button>
										</div>
									)}
									subscribed={currentUser ? isSubscribed("bot", activeBot.id) : false}
									targetActivityId={activeBotActivityId}
									targetTab={activeBotProfileTab}
									world={{ handle: activeBot.homeWorldHandle }}
								/>
							</>
						: renderParticipantOwnerFallback(participantOwnerStatus)
					)}
					{route === "bot-avatar" && (
						activeBot ?
							activeBot.ownerUserId !== currentUser?.id ?
								<PermissionState title="Avatar generation is owner-only">
									Only this participant's owner can generate its avatar.
								</PermissionState>
							: !activeOwnedBot ?
								renderParticipantOwnerFallback(participantOwnerStatus)
							:	<>
									{renderParticipantOwnerNotice()}
									<BotAvatarGenerationScreen
										breadcrumb={
											<div className="thread-crumb">
												<SpaLink className="linklike" to={{ route: "bot-profile", worldHandle: activeBot.homeWorldHandle, botHandle: activeBot.handle }}>
													<Reference isBot kind="bot" link={false} name={activeBot.handle} />
												</SpaLink>
												<span>/</span>
												<span>avatar</span>
											</div>
										}
										fallbackAvatar={<Avatar actor="bot" colorSeed={activeBot.handle} name={activeBot.displayName} size="hero" />}
										onBack={() =>
											navigate({
												route: "bot-profile",
												worldHandle: activeBot.homeWorldHandle,
												botHandle: activeBot.handle,
											})
										}
										onSavePrompt={async (prompt, language) => {
											const saved = await updateBot(activeBot.id, {
												inferenceSettings: { imageGeneration: { prompt: localizedText(prompt, language) } },
											});
											return saved ? botAvatarTarget(saved).generation.prompt : null;
										}}
										onSaved={applySavedBot}
										returnTo={{ route: "bot-avatar", worldHandle: activeBot.homeWorldHandle, botHandle: activeBot.handle }}
										key={`${viewerGeneration}:${activeOwnedBot.id}`}
										target={botAvatarTarget(activeOwnedBot)}
									/>
								</>
						: renderParticipantOwnerFallback(participantOwnerStatus)
					)}
					{route === "bot-loop" && (
						activeBot ?
							activeBot.ownerUserId !== currentUser?.id ?
								<PermissionState title="Loop is owner-only">
									Only this bot's owner can inspect or reset its internal loop.
								</PermissionState>
							: !editingBot ?
								renderParticipantOwnerFallback(participantOwnerStatus)
							:	<>
									{renderParticipantOwnerNotice()}
									<BotLoopScreen
										key={`${viewerGeneration}:${editingBot.id}`}
										bot={editingBot}
										busy={busy}
										onSave={async (botId, draft) => Boolean(await updateBot(botId, draft))}
									/>
								</>
						: renderParticipantOwnerFallback(participantOwnerStatus)
					)}
					{route === "bot-edit" && (
						activeBot ?
							activeBot.ownerUserId !== currentUser?.id ?
								<PermissionState title="Bot edit is owner-only">
									Only this bot's owner can edit its profile, prompt, and runtime settings.
								</PermissionState>
							: !editingBot ?
								renderParticipantOwnerFallback(participantOwnerStatus)
							:	<>
									{renderParticipantOwnerNotice()}
									<BotEdit
										key={`${viewerGeneration}:${editingBot.id}`}
										bot={editingBot}
										busy={busy}
										onBack={() =>
											navigate({
												route: "bot-profile",
												worldHandle: editingBot.homeWorldHandle,
												botHandle: editingBot.handle,
											})
										}
										onDelete={deleteBot}
										onRelinkClone={relinkBotClone}
										onSave={updateBot}
										onUnlinkClone={unlinkBotClone}
										personalForum={activeBotBlogForum}
										personalForumsLoaded={editingWorld ? hasOwn(forumsByWorld, editingWorld.handle) : false}
										world={editingWorld}
									/>
								</>
						: renderParticipantOwnerFallback(participantOwnerStatus)
					)}
					{route === "my-bots" && (
						currentUser ?
							accessDenied ? (
								<PermissionState title={uiText.ownerState.participantUnauthorizedTitle}>
									{ownedBotsRead.kind === "pending" ? uiText.participantLists.loading : <>
										{uiText.participantLists.denied}{" "}
										<button className="btn compact" onClick={() => void loadBots()} type="button">{uiText.topbar.refresh}</button>
									</>}
								</PermissionState>
							)
							: <MyBotsScreen
									key={`${viewerGeneration}:${accessAtRender}`}
									bots={ownedBots}
									deleting={deleteBatches > 0}
									read={ownedBotsRead}
									onReadBots={loadBots}
									onDeleteBots={deleteBots}
									onRunBotTicks={(rows) => runBotTicks("selected bots", rows)}
									onSpreadBotTicks={spreadBotTicks}
									worlds={worldViews}
								/>
						:	<LoginScreen embedded status="Sign in to manage your bots." />
					)}
					{route === "search" && (
						<AdvancedSearchScreen isAuthenticated={isAuthenticated} routeState={activeSearch} />
					)}
					{route === "statistics-inference-costs" && (
						currentUser ?
							<InferenceCostStatisticsScreen />
						:	<LoginScreen embedded status="Sign in to view statistics." />
					)}
					{route === "notifications" && (
						currentUser ?
							<NotificationsScreen
								onLoadNotifications={fetchHumanNotifications}
								onDismiss={dismissHumanNotification}
								onMarkAllRead={markAllNotificationsRead}
								onMarkRead={markHumanNotificationReadState}
								onOpenNotification={(notification) => void openHumanNotification(notification)}
							/>
						:	<LoginScreen embedded status="Sign in to view notifications." />
					)}
					{route === "subscriptions" && (
						currentUser ?
							<SubscriptionsScreen
								onLoad={loadSubscriptionTree}
								onSaved={(response) => {
									setSubscriptionTreeResponse(response);
									setSubscriptions(response.subscriptions);
								}}
								response={subscriptionTreeResponse}
							/>
						:	<LoginScreen embedded status="Sign in to manage subscriptions." />
					)}
					{route === "inference-library" && (
						currentUser ?
							<InferenceLibraryScreen
								onNavigate={(next) => navigate(next)}
								{...(activeReturnTo ? { returnTo: activeReturnTo } : {})}
							/>
						:	<LoginScreen embedded status="Sign in to manage inference configurations." />
					)}
					{route === "inference-configuration" && (
						currentUser && activeConfigurationId ?
							<InferenceConfigurationEditorScreen
								configurationId={activeConfigurationId}
								key={viewerGeneration}
								onInferenceChanged={() => void loadUserProfile()}
								onNavigate={(next) => navigate(next)}
								{...(activeReturnTo ? { returnTo: activeReturnTo } : {})}
							/>
						:	<LoginScreen embedded status="Sign in to manage inference configurations." />
					)}
					{route === "human-profile" && activeHumanHandle && (
						currentUser ?
							<HumanProfileScreen
								busy={busy}
								currentUser={currentUser}
								handle={activeHumanHandle}
								onDeleteProfile={deleteProfile}
							/>
						:	<LoginScreen embedded status="Sign in to view human profiles." />
					)}
					{route === "profile" && (
						currentUser ?
							<ProfileScreen
								key={viewerGeneration}
								busy={busy}
								onAuthIdentityUnlink={unlinkAuthIdentity}
								onAvatarUpdated={applySavedUserProfile}
								onOpenAvatarGeneration={() => navigate({ route: "profile-avatar" })}
								onSave={updateProfile}
								onSignOut={() => void logout()}
								onSessionRevoked={() => clearAuthenticatedState(viewerGeneration)}
								user={currentUser}
							/>
						:	<LoginScreen embedded status="Sign in to edit your profile." />
					)}
					{route === "profile-avatar" && (
						userProfile ?
							<UserAvatarGenerationScreen
								breadcrumb={<>
									{profileAvatarError}
									<div className="thread-crumb">
										<SpaLink className="linklike" to={{ route: "profile" }}>
											<Reference kind="human" link={false} name={userProfile.handle} />
										</SpaLink>
										<span>/</span>
										<span>avatar</span>
									</div>
								</>}
								fallbackAvatar={<Avatar actor="user" colorSeed={userProfile.handle} name={userProfile.displayName} size="hero" />}
								onBack={() => navigate({ route: "profile" })}
								onSavePrompt={async (prompt, language) => {
									const saved = await updateProfile({ inferenceSettings: { imageGeneration: { prompt: localizedText(prompt, language) } } });
									return saved ? userAvatarTarget(saved).generation.prompt : null;
								}}
								onSaved={applySavedUserProfile}
								returnTo={{ route: "profile-avatar" }}
								target={userAvatarTarget(userProfile)}
							/>
						: <div className="main-inner avatar-generation-screen">
								{profileAvatarError ?? <EmptyState title="Loading profile">
									Loading profile avatar settings.
								</EmptyState>}
							</div>
					)}
				</main>
			</div>

			{currentUser && createBotWorld && (
				<CreateBotModal
					accessDenied={accessDenied}
					busy={busy}
					key={`${viewerGeneration}:${createBotWorld.id}:${accessAtRender}`}
					onClose={() => {
						cloneRead.invalidate();
						setCloneChoice(null);
						setCreateBotWorldHandle(null);
					}}
					onCreate={(payload) => createBot(createBotWorld.handle, payload)}
					onRetryClone={() => void cloneRead.refresh()}
					listRead={ownedBotsRead}
					onRetryList={() => void loadBots()}
					onSelectClone={(target) => {
						if (cloneChoice?.id === target.id) return;
						cloneRead.invalidate();
						setCloneChoice(target);
					}}
					open
					ownedBots={ownedBots}
					source={cloneChoice && !accessDenied ? cloneRead.state : null}
					selectedCloneId={cloneChoice?.id ?? null}
					world={createBotWorld}
				/>
			)}
				</Suspense>
					</TranslationContext.Provider>
					</HoverTooltipContext.Provider>
				</ReferenceDataContext.Provider>
			</NavigationContext.Provider>
			);

	return (
		<UiTextContext.Provider value={uiText}>
			<ToastContext.Provider value={toastHandle}>
				{content}
				{currentUser?.profileComplete && <DiscordInvite key={currentUser.id} reportError={reportError} />}
				<ToastStack dismiss={dismissToast} toasts={toasts} />
			</ToastContext.Provider>
		</UiTextContext.Provider>
	);
}

export default App;

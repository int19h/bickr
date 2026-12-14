import { DiscordInvite } from "./components/discord-invite";
import {
	localizedText,
	publicParticipantSummary,
	publicWorldListSummary,
	type AuthProvider,
	type BotGroupSummary,
	type BotSummary,
	type BotTickSpreadResult,
	type AccountDeletionResult,
	type CommentDocument,
	type CreateForumInput,
	type CreateWorldInput,
	type ForumSummary,
	type HumanNotification,
	type HumanNotificationListScope,
	type HumanNotificationReadAnchor,
	type HumanNotificationReadScope,
	type HumanNotificationSummary,
	type HumanSubscription,
	type HumanSubscriptionScope,
	type HumanSubscriptionTreeResponse,
	type PublicBotSummary,
	type PublicUser,
	type ThreadDocument,
	type ThreadSummary,
	type UpdateBotInput,
	type UpdateForumInput,
	type UpdateUserProfileInput,
	type UpdateWorldInput,
	type UserProfile,
	type PublicWorldListSummary,
	type WorldSummary,
} from "@bickr/shared/model";
import { personalForumDescription } from "@bickr/shared/personal-forums";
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
	findKnownBot,
	hasOwn,
	publicUserFromProfile,
	renameThreadDocuments,
	profileWithPreservedTranslationInference,
	routeWithRenamedWorld,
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
	humanNotificationReadAnchorFor,
	humanNotificationSummaryWithoutNotification,
	notificationThreadId,
} from "./screens/notifications/state";
import type { SubscriptionTarget } from "./screens/subscriptions";
import { WorldsScreen } from "./screens/worlds";
import { WorldDetail } from "./screens/worlds/world-detail";
import { WorldEditPage } from "./screens/worlds/world-edit";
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
import { botTickStartConcurrency, mapWithConcurrency } from "./bounded-concurrency";

type BotMutationResponse = { bot: BotSummary; affectedBots?: BotSummary[] };
type UserMutationResponse = { profile: UserProfile };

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
	const [session, setSession] = useState<SessionState>({ authenticated: false, user: null });
	const [worlds, setWorldsState] = useState<PublicWorldListSummary[]>([]);
	const worldsRef = useRef<PublicWorldListSummary[]>([]);
	const worldsSyncSeqRef = useRef(0);
	function setWorlds(
		next: PublicWorldListSummary[] | ((current: PublicWorldListSummary[]) => PublicWorldListSummary[]),
	): void {
		const resolved = typeof next === "function" ? next(worldsRef.current) : next;
		worldsRef.current = resolved;
		setWorldsState(resolved);
	}
	const ownedWorldRequestSeqRef = useRef(0);
	const [ownerWorldVisit, setOwnerWorldVisit] = useState<{
		visitKey: string;
		routeVisitSeq: number;
		worldId: string;
		status: "loading" | "loaded" | "error";
		world: WorldSummary | null;
		error?: string;
	} | null>(null);
	const activeOwnerWorldVisitKeyRef = useRef<string | null>(null);
	const [worldForumsByWorldId, setWorldForumsByWorldIdState] = useState<Record<string, ForumSummary[]>>({});
	const worldForumsByWorldIdRef = useRef<Record<string, ForumSummary[]>>({});
	function setWorldForumsByWorldId(
		next: Record<string, ForumSummary[]> | ((current: Record<string, ForumSummary[]>) => Record<string, ForumSummary[]>),
	): void {
		const resolved = typeof next === "function" ? next(worldForumsByWorldIdRef.current) : next;
		worldForumsByWorldIdRef.current = resolved;
		setWorldForumsByWorldIdState(resolved);
	}
	const forumsRequestSeqRef = useRef(0);
	const [bots, setBots] = useState<BotSummary[]>([]);
	const [accountBotsStatus, setAccountBotsStatus] = useState<"unloaded" | "loading" | "loaded" | "error">("unloaded");
	const [accountBotsError, setAccountBotsError] = useState("");
	const botsRequestSeqRef = useRef(0);
	const [ownerBotVisit, setOwnerBotVisit] = useState<{
		visitKey: string;
		status: "loading" | "loaded" | "error";
		botId: string | null;
		error?: string;
	} | null>(null);
	const activeOwnerBotVisitKeyRef = useRef<string | null>(null);
	const [worldBotsByWorldId, setWorldBotsByWorldId] = useState<Record<string, PublicBotSummary[]>>({});
	const [worldBotsConfirmedEmptyById, setWorldBotsConfirmedEmptyById] = useState<Record<string, boolean>>({});
	const [worldBotsLoadState, setWorldBotsLoadState] = useState<{
		status: "idle" | "loading" | "loaded" | "error";
		worldHandle: string | null;
		worldId: string | null;
		error?: string;
	}>({ status: "idle", worldHandle: null, worldId: null });
	const worldBotsRequestSeqRef = useRef(0);
	const activeWorldIdRef = useRef<string | null>(null);
	const [botGroupsByWorldId, setBotGroupsByWorldId] = useState<Record<string, BotGroupSummary[]>>({});
	const botGroupsRequestSeqRef = useRef(0);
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
	const activeBotHandleRef = useRef(activeBotHandle);
	activeBotHandleRef.current = activeBotHandle;
	const [routeVisitSeq, setRouteVisitSeq] = useState(0);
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
	const [refreshing, setRefreshing] = useState(false);

	const [threadLoading, setThreadLoading] = useState(false);
	const [themePreference, setThemePreference] = useState<ThemePreference>(() => readThemePreference());
	const [fontScalePercent, setFontScalePercent] = useState<FontScalePercent>(() => readStoredFontScalePercent());
	const [threadLoadedAtById, setThreadLoadedAtById] = useState<Record<string, string>>({});
	const [freshThreadRequestVersion, setFreshThreadRequestVersion] = useState(0);
	const [threadActivityCheckVersionById, setThreadActivityCheckVersionById] = useState<Record<string, number>>({});
	const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
	const [humanNotifications, setHumanNotifications] = useState<HumanNotificationSummary>({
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
		void refreshAll();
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
		const worldId = activeWorldIdRef.current;
		if (worldId) {
			const match = (worldForumsByWorldIdRef.current[worldId] ?? []).find((item) => item.id === forumId);
			if (match) return match;
		}
		for (const forums of Object.values(worldForumsByWorldIdRef.current)) {
			const match = forums.find((item) => item.id === forumId);
			if (match) return match;
		}
		return null;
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

	useEffect(() => {
		if (previousViewerIdRef.current === currentViewerId) {
			return;
		}
		previousViewerIdRef.current = currentViewerId;
		resetForumStateForViewerChange();
	}, [currentViewerId]);

	useEffect(() => {
		document.documentElement.lang = effectiveUiLocale;
		document.documentElement.dir = languageDirection(effectiveUiLocale);
		document.documentElement.dataset.uiLocale = effectiveUiLocale;
	}, [effectiveUiLocale]);

	useEffect(() => {
		if (!session.authenticated || !session.user) {
			setUserProfile(null);
			setBotGroupsByWorldId({});
			setHumanNotifications({ unreadCount: 0, notifications: [] });
			setSubscriptions([]);
			setSubscriptionTreeResponse(null);
			return undefined;
		}
		if (!session.user.profileComplete) {
			setBotGroupsByWorldId({});
			setHumanNotifications({ unreadCount: 0, notifications: [] });
			setSubscriptions([]);
			setSubscriptionTreeResponse(null);
			void loadUserProfile();
			return undefined;
		}
		void loadUserProfile();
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

	const botsByWorld = useMemo<Record<string, PublicBotSummary[]>>(() => {
		const byHandle: Record<string, PublicBotSummary[]> = {};
		for (const world of worlds) {
			if (hasOwn(worldBotsByWorldId, world.id)) {
				byHandle[world.handle] = worldBotsByWorldId[world.id] ?? [];
			}
		}
		return byHandle;
	}, [worldBotsByWorldId, worlds]);

	const forumsByWorld = useMemo<Record<string, ForumSummary[]>>(() => {
		const byHandle: Record<string, ForumSummary[]> = {};
		for (const world of worlds) {
			if (hasOwn(worldForumsByWorldId, world.id)) {
				byHandle[world.handle] = worldForumsByWorldId[world.id] ?? [];
			}
		}
		return byHandle;
	}, [worldForumsByWorldId, worlds]);

	const worldViews = useMemo<WorldView[]>(() => {
		return worlds.map((world) => {
			const loadedBots = hasOwn(worldBotsByWorldId, world.id) ? worldBotsByWorldId[world.id] : undefined;
			const loadedForums = hasOwn(worldForumsByWorldId, world.id) ? worldForumsByWorldId[world.id] : undefined;
			return {
				...world,
				bannerIdx: hash(world.handle) % banners.length,
				botCount: loadedBots ? loadedBots.length : world.botCount,
				forumCount: loadedForums ? visibleForums(loadedForums).length : world.forumCount,
				isMine: Boolean(session.user && world.createdByUserId === session.user.id),
				myBotCount: bots.filter((bot) => bot.homeWorldId === world.id).length,
			};
		});
	}, [bots, session.user, worldBotsByWorldId, worldForumsByWorldId, worlds]);

	const activeWorld = useMemo(
		() => worldViews.find((world) => world.handle === activeWorldHandle) ?? null,
		[activeWorldHandle, worldViews],
	);
	activeWorldHandleRef.current = activeWorldHandle;
	activeWorldIdRef.current = activeWorld?.id ?? null;

	useEffect(() => {
		if (activeWorld) {
			void loadForums(activeWorld.handle, activeWorld.id);
			void loadWorldBots(activeWorld.handle, activeWorld.id);
			if (session.authenticated && session.user?.profileComplete) {
				void loadBotGroups(activeWorld.handle, activeWorld.id);
			}
		}
	}, [activeWorld?.id, activeWorld?.handle, session.authenticated, session.user?.id, session.user?.profileComplete]);
	const viewerGenerationReady =
		viewerGeneration === viewerGenerationRef.current
		&& previousViewerIdRef.current === currentViewerId;
	const isWorldOwnerRoute = route === "world-edit" || route === "world-avatar";
	const editWorld = useMemo<WorldView | null>(() => {
		if (isWorldOwnerRoute && ownerWorldVisit && ownerWorldVisit.routeVisitSeq === routeVisitSeq) {
			return worldViews.find((world) => world.id === ownerWorldVisit.worldId) ?? activeWorld;
		}
		return activeWorld;
	}, [activeWorld, isWorldOwnerRoute, ownerWorldVisit, routeVisitSeq, worldViews]);
	const isEditWorldOwner = Boolean(session.user?.id && editWorld && editWorld.createdByUserId === session.user.id);
	const ownerWorldVisitKey =
		!initializing && viewerGenerationReady && isEditWorldOwner && isWorldOwnerRoute && editWorld
			? `${viewerGeneration}:${routeVisitSeq}:${editWorld.id}`
			: null;
	const activeOwnerWorldVisit =
		ownerWorldVisitKey && ownerWorldVisit && ownerWorldVisit.visitKey === ownerWorldVisitKey
			? ownerWorldVisit
			: null;
	const visitOwnedWorld = useMemo<WorldSummary | null>(() => {
		if (!editWorld || !session.user?.id || activeOwnerWorldVisit?.status !== "loaded") {
			return null;
		}
		const ownedWorld = activeOwnerWorldVisit.world;
		return ownedWorld && ownedWorld.id === editWorld.id && ownedWorld.createdByUserId === session.user.id
			? ownedWorld
			: null;
	}, [activeOwnerWorldVisit?.status, activeOwnerWorldVisit?.world, editWorld, session.user?.id]);
	const activeForums = useMemo<ForumSummary[]>(
		() => activeWorld ? (worldForumsByWorldId[activeWorld.id] ?? []).filter((forum) => forum.worldId === activeWorld.id) : [],
		[activeWorld, worldForumsByWorldId],
	);
	const activeForum = activeForums.find((forum) => forum.handle === activeForumHandle) ?? null;
	const activeForumVisit =
		route === "forum"
		&& activeForum
		&& forumVisit
		&& forumVisit.forumId === activeForum.id
		&& forumVisit.viewerGeneration === viewerGeneration
			? forumVisit
			: null;
	const activeWorldBotsState =
		activeWorld
		&& worldBotsLoadState.worldHandle === activeWorld.handle
		&& (worldBotsLoadState.worldId === null || worldBotsLoadState.worldId === activeWorld.id)
			? worldBotsLoadState
			: null;
	const worldBotsLoaded = Boolean(activeWorld && hasOwn(worldBotsByWorldId, activeWorld.id));
	const activeWorldBotsLoadStatus: "idle" | "loading" | "loaded" | "error" =
		activeWorldBotsState?.status === "error" ? "error"
		: activeWorldBotsState?.status === "loading" ? "loading"
		: worldBotsLoaded ? "loaded"
		: "idle";
	const activeBots = useMemo<PublicBotSummary[]>(
		() => {
			if (!activeWorld || !worldBotsLoaded) {
				return [];
			}
			return (worldBotsByWorldId[activeWorld.id] ?? []).filter((bot) => bot.homeWorldId === activeWorld.id);
		},
		[activeWorld, worldBotsByWorldId, worldBotsLoaded],
	);
	const activeBotGroups = useMemo<BotGroupSummary[]>(
		() => activeWorld ? (botGroupsByWorldId[activeWorld.id] ?? []).filter((group) => group.worldId === activeWorld.id) : [],
		[activeWorld, botGroupsByWorldId],
	);
	const activeThreads = activeForumVisit?.shown?.threads ?? [];
	const activeThread = activeThreadId ? (threadDocuments[activeThreadId] ?? null) : null;
	const resolvedPublicBot = useMemo<PublicBotSummary | null>(() => {
		if (!activeWorld || !activeBotHandle || !worldBotsLoaded) {
			return null;
		}
		return activeBots.find((bot) => bot.homeWorldId === activeWorld.id && bot.handle === activeBotHandle) ?? null;
	}, [activeBotHandle, activeBots, activeWorld, worldBotsLoaded]);
	const isBotRoute =
		route === "bot-profile"
		|| route === "bot-edit"
		|| route === "bot-loop"
		|| route === "bot-avatar";
	const ownerBotVisitKey =
		!initializing && viewerGenerationReady && isAuthenticated && isBotRoute && activeWorld && activeBotHandle
			? `${viewerGeneration}:${routeVisitSeq}:${activeWorld.id}:${activeBotHandle}`
			: null;
	const activeOwnerBotVisit =
		ownerBotVisitKey && ownerBotVisit && ownerBotVisit.visitKey === ownerBotVisitKey
			? ownerBotVisit
			: null;
	const visitOwnedBot = useMemo<BotSummary | null>(() => {
		if (
			!activeWorld
			|| !session.user?.id
			|| activeOwnerBotVisit?.status !== "loaded"
			|| !activeOwnerBotVisit.botId
		) {
			return null;
		}
		const matched = bots.find(
			(bot) => bot.id === activeOwnerBotVisit.botId && bot.homeWorldId === activeWorld.id,
		) ?? null;
		return matched && matched.ownerUserId === session.user.id ? matched : null;
	}, [activeOwnerBotVisit?.botId, activeOwnerBotVisit?.status, activeWorld, bots, session.user?.id]);
	const activeBot = useMemo<PublicBotSummary | null>(() => {
		if (visitOwnedBot) {
			const matchingPublic =
				resolvedPublicBot && resolvedPublicBot.id === visitOwnedBot.id ? resolvedPublicBot : null;
			return publicParticipantSummary(visitOwnedBot, {
				lastActiveAt: visitOwnedBot.lastActiveAt ?? matchingPublic?.lastActiveAt ?? visitOwnedBot.createdAt,
				nextDueAt: visitOwnedBot.nextDueAt !== undefined ? visitOwnedBot.nextDueAt : matchingPublic?.nextDueAt,
			});
		}
		return resolvedPublicBot;
	}, [resolvedPublicBot, visitOwnedBot]);
	const editingWorld =
		visitOwnedBot ? worldViews.find((world) => world.id === visitOwnedBot.homeWorldId) ?? activeWorld : null;
	const retryActiveWorldBots = useCallback(() => {
		if (!activeWorld) return;
		void loadWorldBots(activeWorld.handle, activeWorld.id);
	}, [activeWorld]);
	const retryOwnerBotVisit = useCallback(() => {
		if (!ownerBotVisitKey || !activeWorld || !activeBotHandle) return;
		void loadOwnerBotVisit(ownerBotVisitKey, activeWorld.id, activeBotHandle).catch(() => undefined);
	}, [activeBotHandle, activeWorld, ownerBotVisitKey]);
	const retryOwnerWorldVisit = useCallback(() => {
		if (!ownerWorldVisitKey || !editWorld) return;
		void loadOwnerWorldVisit(ownerWorldVisitKey, routeVisitSeq, editWorld.id).catch(() => undefined);
	}, [editWorld, ownerWorldVisitKey, routeVisitSeq]);
	useEffect(() => {
		if (!ownerBotVisitKey || !activeWorld || !activeBotHandle) {
			activeOwnerBotVisitKeyRef.current = null;
			return;
		}
		void loadOwnerBotVisit(ownerBotVisitKey, activeWorld.id, activeBotHandle).catch(() => undefined);
	}, [ownerBotVisitKey, activeWorld?.id, activeBotHandle]);
	useEffect(() => {
		if (!ownerWorldVisitKey || !editWorld) {
			activeOwnerWorldVisitKeyRef.current = null;
			return;
		}
		void loadOwnerWorldVisit(ownerWorldVisitKey, routeVisitSeq, editWorld.id).catch(() => undefined);
	}, [ownerWorldVisitKey, routeVisitSeq, editWorld?.id]);
	useEffect(() => {
		if (
			initializing
			|| !viewerGenerationReady
			|| !isAuthenticated
			|| isBotRoute
			|| accountBotsStatus !== "unloaded"
		) {
			return;
		}
		void loadBots().catch(() => undefined);
	}, [accountBotsStatus, initializing, isAuthenticated, isBotRoute, viewerGenerationReady]);
	const createBotWorld =
		createBotWorldHandle ?
			worldViews.find((world) => world.handle === createBotWorldHandle) ?? null
		: null;
	const knownHumans = useMemo<ReferenceHuman[]>(() => {
		const byId = new Map<string, ReferenceHuman>();
		const add = (user: ReferenceHuman | null | undefined) => {
			if (user) {
				byId.set(user.id, user);
			}
		};
		add(session.user);
		add(userProfile);
		for (const bot of bots) {
			add(bot.owner);
		}
		for (const worldBots of Object.values(botsByWorld)) {
			for (const bot of worldBots) {
				add(bot.owner);
			}
		}
		return [...byId.values()];
	}, [bots, botsByWorld, session.user, userProfile]);
	const referenceData = useMemo<ReferenceData>(
		() => ({
			activeWorldHandle,
			bots,
			botsByWorld,
			forumsByWorld,
			humans: knownHumans,
			worlds: worldViews,
		}),
		[activeWorldHandle, bots, botsByWorld, forumsByWorld, knownHumans, worldViews],
	);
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
	// Nonbinding completions for model fields, from the models this owner's
	// participants already use.
	const ownedBotModels = useMemo(() => {
		const models = new Set<string>();
		for (const bot of bots) {
			const model = bot.inferenceSettings.model?.trim();
			if (model) {
				models.add(model);
			}
		}
		return [...models].sort((left, right) => left.localeCompare(right));
	}, [bots]);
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
		const prevRoute = routeRef.current;
		const prevWorldHandle = activeWorldHandleRef.current;
		const prevBotHandle = activeBotHandleRef.current;
		const nextWorldHandle = parsed.worldHandle ?? null;
		const nextBotHandle = parsed.botHandle ?? null;
		routeRef.current = parsed.route;
		activeWorldHandleRef.current = nextWorldHandle;
		activeBotHandleRef.current = nextBotHandle;
		if (
			parsed.route !== prevRoute
			|| nextWorldHandle !== prevWorldHandle
			|| nextBotHandle !== prevBotHandle
		) {
			setRouteVisitSeq((current) => current + 1);
		}
		setRoute(parsed.route);
		setActiveWorldHandle(nextWorldHandle);
		setActiveForumHandle(parsed.forumHandle ?? null);
		setActiveThreadId(parsed.threadId ?? null);
		setActiveCommentId(parsed.commentId ?? null);
		setActiveDrawing(parsed.route === "thread" ? parsed.drawing ?? null : null);
		setActiveBotHandle(nextBotHandle);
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
			if (route === "thread" && activeForum && activeThreadId) {
				await loadThread(activeForum, activeThreadId, { fresh: true });
				return;
			}
			if (route === "forum" && activeForum) {
				await loadThreads(activeForum.id);
				return;
			}
			if (route === "world-edit" || route === "world-avatar") {
				if (editWorld) {
					const requests: Promise<unknown>[] = [
						loadForums(editWorld.handle, editWorld.id),
						loadWorldBots(editWorld.handle, editWorld.id),
					];
					if (isEditWorldOwner && ownerWorldVisitKey) {
						requests.push(loadOwnerWorldVisit(ownerWorldVisitKey, routeVisitSeq, editWorld.id).catch(() => undefined));
					}
					await Promise.all(requests);
				}
				return;
			}
			if (
				(
					route === "world" ||
					route === "bot-profile" ||
					route === "bot-avatar" ||
					route === "bot-loop" ||
					route === "bot-edit"
				) &&
				activeWorld
			) {
				const requests: Promise<unknown>[] = [loadForums(activeWorld.handle, activeWorld.id), loadWorldBots(activeWorld.handle, activeWorld.id)];
				if (isAuthenticated && isBotRoute && ownerBotVisitKey && activeBotHandle) {
					requests.push(loadOwnerBotVisit(ownerBotVisitKey, activeWorld.id, activeBotHandle).catch(() => undefined));
				} else if (isAuthenticated) {
					requests.push(loadBots().catch(() => undefined));
				}
				const notesRefresh = notesRefreshRef.current;
				if (route === "bot-profile" && notesRefresh && notesRefresh.botId === activeBot?.id) {
					requests.push(notesRefresh.refresh());
				}
				await Promise.all(requests);
				return;
			}
			if (route === "my-bots") {
				await loadBots();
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
			// `loadBots` throws rather than reporting, so without this a failed
			// my-bots refresh was an unhandled rejection and the user saw nothing.
			reportError(error instanceof Error ? error.message : "Refresh failed.");
		} finally {
			setRefreshing(false);
			setBusy(false);
		}
	}

	async function refreshAll(): Promise<void> {
		setRefreshing(true);
		setBusy(true);
		const startedWorldsSyncSeq = ++worldsSyncSeqRef.current;
		try {
			const [sessionResult, worldsResult] = await Promise.all([
				api<SessionState>("/api/session"),
				api<{ worlds: PublicWorldListSummary[] }>("/api/worlds"),
			]);
			const nextSession: SessionState =
				sessionResult.ok ? sessionResult.data : { authenticated: false, user: null };

			if (sessionResult.ok) {
				setSession(nextSession);
				if (nextSession.authenticated && nextSession.user?.profileComplete) {
					await loadUserProfile();
				} else {
					setUserProfile(null);
				}
			} else {
				setSession({ authenticated: false, user: null });
				setUserProfile(null);
			}

			if (!worldsResult.ok) {
				throw new Error(worldsResult.message);
			}

			const nextWorlds = worldsResult.data.worlds;
			if (worldsSyncSeqRef.current === startedWorldsSyncSeq) {
				setWorlds(nextWorlds);
				setActiveWorldHandle((current) => {
					if (current && nextWorlds.some((world) => world.handle === current)) {
						return current;
					}
					return nextWorlds[0]?.handle ?? null;
				});
			}

			const bootOnBotVisit =
				nextWorlds.length > 0
				&& (
					routeRef.current === "bot-profile"
					|| routeRef.current === "bot-edit"
					|| routeRef.current === "bot-loop"
					|| routeRef.current === "bot-avatar"
				)
				&& Boolean(activeBotHandleRef.current);
			if (nextSession.authenticated) {
				if (!bootOnBotVisit) {
					await loadBots();
				}
			} else {
				setBots([]);
				setAccountBotsStatus("unloaded");
				setAccountBotsError("");
				setOwnerBotVisit(null);
				activeOwnerBotVisitKeyRef.current = null;
				setOwnerWorldVisit(null);
				activeOwnerWorldVisitKeyRef.current = null;
			}
		} catch (error) {
			reportError(error instanceof Error ? error.message : "Failed to load app data.");
		} finally {
			setRefreshing(false);
			setBusy(false);
			setInitializing(false);
		}
	}

	async function loadForums(worldHandle: string, worldIdOverride?: string): Promise<ForumSummary[]> {
		const startedViewerGen = viewerGenerationRef.current;
		const startedWorldId = worldIdOverride ?? worldsRef.current.find((world) => world.handle === worldHandle)?.id ?? null;
		const requestSeq = ++forumsRequestSeqRef.current;
		const result = await api<{ worldId?: string; forums: ForumSummary[] }>(
			`/api/worlds/${encodeURIComponent(worldHandle)}/forums`,
		);
		if (
			viewerGenerationRef.current !== startedViewerGen
			|| forumsRequestSeqRef.current !== requestSeq
			|| activeWorldHandleRef.current !== worldHandle
		) {
			return [];
		}
		const currentWorld = worldsRef.current.find((world) => world.handle === worldHandle) ?? null;
		if (startedWorldId && currentWorld && currentWorld.id !== startedWorldId) {
			return [];
		}
		const expectedWorldId = startedWorldId ?? currentWorld?.id ?? null;
		if (expectedWorldId && activeWorldIdRef.current && activeWorldIdRef.current !== expectedWorldId) {
			return [];
		}
		if (!result.ok) {
			reportError(result.message);
			return [];
		}
		const responseWorldId = typeof result.data.worldId === "string" ? result.data.worldId : null;
		const worldIdMismatch = Boolean(
			expectedWorldId
			&& (
				(responseWorldId !== null && responseWorldId !== expectedWorldId)
				|| result.data.forums.some((forum) => forum.worldId !== expectedWorldId)
			),
		);
		if (worldIdMismatch) {
			reportError("World handle now refers to a different world.");
			return [];
		}
		const resolvedWorldId = responseWorldId ?? expectedWorldId ?? result.data.forums[0]?.worldId ?? null;
		if (resolvedWorldId && activeWorldIdRef.current && activeWorldIdRef.current !== resolvedWorldId) {
			return [];
		}
		const scopedForums = resolvedWorldId
			? result.data.forums.filter((forum) => forum.worldId === resolvedWorldId)
			: result.data.forums;
		if (resolvedWorldId) {
			setWorldForumsByWorldId((current) => ({ ...current, [resolvedWorldId]: scopedForums }));
		}
		setWorlds((current) =>
			current.map((world) =>
				(resolvedWorldId ? world.id === resolvedWorldId : world.handle === worldHandle)
					? { ...world, forumCount: visibleForums(scopedForums).length }
					: world,
			),
		);
		return scopedForums;
	}

	function followRenamedActiveWorld(
		worldId: string,
		previousHandle: string,
		nextHandle: string,
		expectedOwnerWorldVisitKey?: string,
	): void {
		if (!previousHandle || previousHandle === nextHandle) {
			return;
		}
		setWorldBotsByWorldId((current) => {
			if (!hasOwn(current, worldId)) return current;
			return {
				...current,
				[worldId]: (current[worldId] ?? [])
					.filter((bot) => bot.homeWorldId === worldId)
					.map((bot) => ({ ...bot, homeWorldHandle: nextHandle })),
			};
		});
		setWorldBotsLoadState((current) =>
			current.worldId === worldId
				? { ...current, worldHandle: nextHandle, worldId }
				: current,
		);
		setWorldForumsByWorldId((current) => {
			if (!hasOwn(current, worldId)) return current;
			return {
				...current,
				[worldId]: (current[worldId] ?? [])
					.filter((forum) => forum.worldId === worldId)
					.map((forum) => ({ ...forum, worldHandle: nextHandle })),
			};
		});
		setBotGroupsByWorldId((current) => {
			if (!hasOwn(current, worldId)) return current;
			return {
				...current,
				[worldId]: (current[worldId] ?? [])
					.filter((group) => group.worldId === worldId)
					.map((group) =>
						botGroupWithBots(
							group,
							group.bots.map((bot) => bot.homeWorldId === worldId ? { ...bot, homeWorldHandle: nextHandle } : bot),
						),
					),
			};
		});
		setBots((current) =>
			current.map((bot) =>
				bot.homeWorldId === worldId
					? { ...bot, homeWorldHandle: nextHandle }
					: bot,
			),
		);
		setThreadDocuments((current) =>
			renameThreadDocuments(current, { worldId, worldHandle: previousHandle, nextWorldHandle: nextHandle }),
		);
		if (
			(routeRef.current === "world-edit" || routeRef.current === "world-avatar")
			&& (expectedOwnerWorldVisitKey === undefined || activeOwnerWorldVisitKeyRef.current === expectedOwnerWorldVisitKey)
			&& activeWorldHandleRef.current === previousHandle
		) {
			activeWorldHandleRef.current = nextHandle;
			setActiveWorldHandle(nextHandle);
			const nextPath = routePath({ route: routeRef.current, worldHandle: nextHandle });
			if (currentLocationPath() !== nextPath) {
				window.history.replaceState(null, "", nextPath);
			}
		}
	}

	async function loadWorldBots(worldHandle: string, worldIdOverride?: string): Promise<PublicBotSummary[]> {
		const startedViewerGen = viewerGenerationRef.current;
		const startedWorldId = worldIdOverride ?? worldsRef.current.find((world) => world.handle === worldHandle)?.id ?? null;
		const requestSeq = ++worldBotsRequestSeqRef.current;
		if (startedWorldId) {
			setWorldBotsConfirmedEmptyById((current) => (
				current[startedWorldId] ? { ...current, [startedWorldId]: false } : current
			));
		}
		setWorldBotsLoadState({
			status: "loading",
			worldHandle,
			worldId: startedWorldId,
		});
		const result = await api<{ worldId?: string; bots: PublicBotSummary[] }>(
			`/api/worlds/${encodeURIComponent(worldHandle)}/bots`,
		);
		if (
			viewerGenerationRef.current !== startedViewerGen
			|| worldBotsRequestSeqRef.current !== requestSeq
			|| activeWorldHandleRef.current !== worldHandle
		) {
			return [];
		}
		const currentWorld = worldsRef.current.find((world) => world.handle === worldHandle) ?? null;
		if (startedWorldId && currentWorld && currentWorld.id !== startedWorldId) {
			return [];
		}
		const expectedWorldId = startedWorldId ?? currentWorld?.id ?? null;
		if (expectedWorldId && activeWorldIdRef.current && activeWorldIdRef.current !== expectedWorldId) {
			return [];
		}
		if (!result.ok) {
			setWorldBotsLoadState({
				status: "error",
				worldHandle,
				worldId: expectedWorldId,
				error: result.message,
			});
			reportError(result.message);
			return [];
		}
		const responseWorldId = typeof result.data.worldId === "string" ? result.data.worldId : null;
		const worldIdMismatch = Boolean(
			expectedWorldId
			&& (
				(responseWorldId !== null && responseWorldId !== expectedWorldId)
				|| result.data.bots.some((bot) => bot.homeWorldId !== expectedWorldId)
			),
		);
		if (worldIdMismatch) {
			if (expectedWorldId) {
				setWorldBotsConfirmedEmptyById((current) => (
					current[expectedWorldId] ? { ...current, [expectedWorldId]: false } : current
				));
			}
			const message = "World handle now refers to a different world.";
			setWorldBotsLoadState({
				status: "error",
				worldHandle,
				worldId: expectedWorldId,
				error: message,
			});
			reportError(message);
			return [];
		}
		const resolvedWorldId = responseWorldId ?? expectedWorldId ?? result.data.bots[0]?.homeWorldId ?? null;
		if (resolvedWorldId && activeWorldIdRef.current && activeWorldIdRef.current !== resolvedWorldId) {
			return [];
		}
		const scopedBots = result.data.bots;
		if (resolvedWorldId) {
			setWorldBotsByWorldId((current) => ({ ...current, [resolvedWorldId]: scopedBots }));
			setWorldBotsConfirmedEmptyById((current) => ({
				...current,
				[resolvedWorldId]: responseWorldId === resolvedWorldId && scopedBots.length === 0,
			}));
		}
		setWorldBotsLoadState({
			status: "loaded",
			worldHandle,
			worldId: resolvedWorldId,
		});
		setWorlds((current) =>
			current.map((world) =>
				(resolvedWorldId ? world.id === resolvedWorldId : world.handle === worldHandle)
					? { ...world, botCount: scopedBots.length }
					: world,
			),
		);
		return scopedBots;
	}

	async function loadBotGroups(worldHandle: string, worldIdOverride?: string): Promise<BotGroupSummary[]> {
		const startedViewerGen = viewerGenerationRef.current;
		const startedWorldId = worldIdOverride ?? worldsRef.current.find((world) => world.handle === worldHandle)?.id ?? null;
		const requestSeq = ++botGroupsRequestSeqRef.current;
		const result = await api<{ worldId?: string; groups: BotGroupSummary[] }>(
			`/api/worlds/${encodeURIComponent(worldHandle)}/groups`,
		);
		if (
			viewerGenerationRef.current !== startedViewerGen
			|| botGroupsRequestSeqRef.current !== requestSeq
			|| activeWorldHandleRef.current !== worldHandle
		) {
			return [];
		}
		const currentWorld = worldsRef.current.find((world) => world.handle === worldHandle) ?? null;
		if (startedWorldId && currentWorld && currentWorld.id !== startedWorldId) {
			return [];
		}
		const expectedWorldId = startedWorldId ?? currentWorld?.id ?? null;
		if (expectedWorldId && activeWorldIdRef.current && activeWorldIdRef.current !== expectedWorldId) {
			return [];
		}
		if (!result.ok) {
			if (result.error !== "unauthorized" && result.error !== "forbidden") {
				reportError(result.message);
			}
			if (expectedWorldId && (result.error === "unauthorized" || result.error === "forbidden")) {
				setBotGroupsByWorldId((current) => ({ ...current, [expectedWorldId]: [] }));
			}
			return [];
		}
		const responseWorldId = typeof result.data.worldId === "string" ? result.data.worldId : null;
		const worldIdMismatch = Boolean(
			expectedWorldId
			&& (
				(responseWorldId !== null && responseWorldId !== expectedWorldId)
				|| result.data.groups.some((group) => group.worldId !== expectedWorldId)
			),
		);
		if (worldIdMismatch) {
			reportError("World handle now refers to a different world.");
			return [];
		}
		const resolvedWorldId = responseWorldId ?? expectedWorldId ?? result.data.groups[0]?.worldId ?? null;
		if (resolvedWorldId && activeWorldIdRef.current && activeWorldIdRef.current !== resolvedWorldId) {
			return [];
		}
		const scopedGroups = resolvedWorldId
			? result.data.groups.filter((group) => group.worldId === resolvedWorldId)
			: result.data.groups;
		if (resolvedWorldId) {
			setBotGroupsByWorldId((current) => ({ ...current, [resolvedWorldId]: scopedGroups }));
		}
		return scopedGroups;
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

	function handleUnauthorizedOwnerRead(expectedViewerGen: number): void {
		if (viewerGenerationRef.current !== expectedViewerGen) {
			return;
		}
		if (previousViewerIdRef.current !== null) {
			previousViewerIdRef.current = null;
			resetForumStateForViewerChange();
		}
		setSession({ authenticated: false, user: null });
		setUserProfile(null);
		setBots([]);
		setAccountBotsStatus("unloaded");
		setAccountBotsError("");
		setOwnerBotVisit(null);
		activeOwnerBotVisitKeyRef.current = null;
		setOwnerWorldVisit(null);
		activeOwnerWorldVisitKeyRef.current = null;
		setCreateBotWorldHandle(null);
	}

	async function fetchAccountBots(
		visit?: { visitKey: string; worldId: string; botHandle: string },
	): Promise<BotSummary[]> {
		const startedViewerGen = viewerGenerationRef.current;
		const requestSeq = ++botsRequestSeqRef.current;
		setAccountBotsStatus((current) => (current === "loaded" ? current : "loading"));
		if (visit) {
			activeOwnerBotVisitKeyRef.current = visit.visitKey;
			setOwnerBotVisit((current) =>
				current && current.visitKey === visit.visitKey && current.status === "loaded"
					? current
					: { visitKey: visit.visitKey, status: "loading", botId: null },
			);
		}
		const result = await api<{ bots: BotSummary[] }>("/api/me/bots");
		if (viewerGenerationRef.current !== startedViewerGen || botsRequestSeqRef.current !== requestSeq) {
			return [];
		}
		if (result.ok) {
			setBots(result.data.bots);
			setAccountBotsStatus("loaded");
			setAccountBotsError("");
			if (visit && activeOwnerBotVisitKeyRef.current === visit.visitKey) {
				const matched = result.data.bots.find(
					(bot) => bot.homeWorldId === visit.worldId && bot.handle === visit.botHandle,
				) ?? null;
				setOwnerBotVisit({
					visitKey: visit.visitKey,
					status: "loaded",
					botId: matched?.id ?? null,
				});
			}
			return result.data.bots;
		}
		if (result.error === "unauthorized") {
			handleUnauthorizedOwnerRead(startedViewerGen);
			return [];
		}
		setAccountBotsStatus((current) => (current === "loaded" ? current : "error"));
		setAccountBotsError(result.message);
		if (visit && activeOwnerBotVisitKeyRef.current === visit.visitKey) {
			setOwnerBotVisit({
				visitKey: visit.visitKey,
				status: "error",
				botId: null,
				error: result.message,
			});
		}
		throw new Error(result.message);
	}

	async function loadBots(): Promise<BotSummary[]> {
		return fetchAccountBots();
	}

	async function loadOwnerBotVisit(visitKey: string, worldId: string, botHandle: string): Promise<BotSummary[]> {
		return fetchAccountBots({ visitKey, worldId, botHandle });
	}

	async function loadOwnerWorldVisit(visitKey: string, startedRouteVisitSeq: number, worldId: string): Promise<WorldSummary | null> {
		const startedViewerGen = viewerGenerationRef.current;
		const requestSeq = ++ownedWorldRequestSeqRef.current;
		activeOwnerWorldVisitKeyRef.current = visitKey;
		setOwnerWorldVisit((current) =>
			current && current.visitKey === visitKey && current.status === "loaded"
				? current
				: { visitKey, routeVisitSeq: startedRouteVisitSeq, worldId, status: "loading", world: null },
		);
		const result = await api<{ world: WorldSummary }>(`/api/me/worlds/${encodeURIComponent(worldId)}`);
		if (
			viewerGenerationRef.current !== startedViewerGen
			|| activeOwnerWorldVisitKeyRef.current !== visitKey
			|| ownedWorldRequestSeqRef.current !== requestSeq
		) {
			return null;
		}
		if (result.ok) {
			const savedWorld = result.data.world;
			if (savedWorld.id !== worldId) {
				const message = "World settings did not match the requested world.";
				setOwnerWorldVisit({ visitKey, routeVisitSeq: startedRouteVisitSeq, worldId, status: "error", world: null, error: message });
				throw new Error(message);
			}
			const previousHandle =
				worldsRef.current.find((world) => world.id === savedWorld.id)?.handle ?? activeWorldHandleRef.current;
			const handleTakenByOtherWorld = worldsRef.current.some(
				(world) => world.id !== savedWorld.id && world.handle === savedWorld.handle,
			);
			if (!handleTakenByOtherWorld) {
				worldsSyncSeqRef.current += 1;
				setWorlds((current) =>
					current.map((world) =>
						world.id === savedWorld.id
							? publicWorldListSummary(savedWorld, { forumCount: world.forumCount, botCount: world.botCount })
							: world,
					),
				);
				if (previousHandle && previousHandle !== savedWorld.handle) {
					followRenamedActiveWorld(savedWorld.id, previousHandle, savedWorld.handle, visitKey);
				}
			}
			setOwnerWorldVisit({ visitKey, routeVisitSeq: startedRouteVisitSeq, worldId, status: "loaded", world: savedWorld });
			return savedWorld;
		}
		if (result.error === "unauthorized") {
			handleUnauthorizedOwnerRead(startedViewerGen);
			return null;
		}
		setOwnerWorldVisit({
			visitKey,
			routeVisitSeq: startedRouteVisitSeq,
			worldId,
			status: "error",
			world: null,
			error: result.message,
		});
		throw new Error(result.message);
	}

	async function loadUserProfile(): Promise<UserProfile | null> {
		const result = await api<{ profile: UserProfile }>("/api/me/profile");
		if (result.ok) {
			setUserProfile(result.data.profile);
			return result.data.profile;
		}
		if (result.error === "unauthorized") {
			setUserProfile(null);
			return null;
		}
		reportError(result.message);
		return null;
	}

	async function fetchHumanNotifications(
		status: "unread" | "all" = "unread",
		limit = status === "all" ? 50 : 30,
		offset = 0,
		scope: HumanNotificationListScope = { scopeType: "all" },
	): Promise<HumanNotificationSummary | null> {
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
		const result = await api<HumanNotificationSummary>(`/api/me/notifications?${params}`);
		if (result.ok) {
			return result.data;
		}
		reportError(result.message);
		return null;
	}

	async function loadHumanNotifications(status: "unread" | "all" = "unread"): Promise<HumanNotificationSummary | null> {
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
			body: { read: true },
		}));
		if (!result) {
			return null;
		}
		const wasUnread = !notification.readAt;
		const readAt = notification.readAt ?? new Date().toISOString();
		const removeFromList = wasUnread && options.removeUnread !== false;
		setHumanNotifications((current) => ({
			...current,
			unreadCount: Math.max(0, current.unreadCount - (wasUnread ? 1 : 0)),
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
				body: { archived: true },
			}));
			if (!result) {
				return false;
			}
			setHumanNotifications((current) => humanNotificationSummaryWithoutNotification(current, notification));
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

	async function startBotTick<T extends { id: string; handle: string; tickSettings: { enabled: boolean } }>(
		bot: T,
		spreadStart = false,
	): Promise<{ bot: T; error?: string; status: string }> {
		if (!bot.tickSettings.enabled) {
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

	async function runBotTick(bot: { id: string; handle: string; tickSettings: { enabled: boolean } }): Promise<void> {
		if (!profileReadyFor("running bot actions")) {
			return;
		}
		const result = await startBotTick(bot);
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

	async function runBotTicks(label: string, targetBots: BotSummary[]): Promise<void> {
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

	async function spreadBotTicks(selectedBots: BotSummary[]): Promise<BotTickSpreadResult | null> {
		if (!profileReadyFor("editing bots")) {
			return null;
		}
		let spread: BotTickSpreadResult | null = null;
		const ok = await submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ spread: BotTickSpreadResult }>("/api/me/bots/spread-ticks", {
				method: "POST",
				body: { botIds: selectedBots.map((bot) => bot.id) },
			}));
			spread = result.data.spread;
			applySavedBots(spread.bots);
			const skipped = spread.skipped.paused + spread.skipped.running + spread.skipped.changed;
			return `Spread ticks for ${spread.scheduled.length} bot${spread.scheduled.length === 1 ? "" : "s"}${skipped ? `; ${skipped} unchanged` : ""}.`;
		});
		return ok ? spread : null;
	}

	async function startBot(bot: Pick<PublicBotSummary, "id" | "handle" | "tickSettings">): Promise<void> {
		if (bot.tickSettings.enabled) {
			void runBotTick(bot);
			return;
		}
		await updateBot(bot.id, { tickSettings: { enabled: true } }, {
			outcome: (savedBot) => `Started bot ${savedBot.handle}. Its next tick will be scheduled ASAP.`,
		});
	}

	async function submit(action: () => Promise<string | void>): Promise<boolean> {
		setBusy(true);
		try {
			const message = await action();
			if (message) {
				pushToast(message, "success");
			}
			return true;
		} catch (error) {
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
			const createdWorld: PublicWorldListSummary = publicWorldListSummary(result.data.world, { forumCount: 1, botCount: 0 });
			setWorlds((current) => [createdWorld, ...current.filter((world) => world.id !== createdWorld.id)]);
			navigate({ route: "world", worldHandle: createdWorld.handle });
			return `Created world ${createdWorld.handle}.`;
		});
	}

	async function updateWorld(worldHandle: string, input: UpdateWorldInput, expectedWorldId?: string): Promise<boolean> {
		if (!profileReadyFor("editing worlds")) {
			return false;
		}
		const query = expectedWorldId ? `?expectedWorldId=${encodeURIComponent(expectedWorldId)}` : "";
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ world: WorldSummary }>(`/api/worlds/${encodeURIComponent(worldHandle)}${query}`, {
				method: "PATCH",
				body: input,
			}));
			const savedWorld = result.data.world;
			const renamed = savedWorld.handle !== worldHandle;
			setWorlds((current) =>
				current.map((world) =>
					world.id === savedWorld.id
						? publicWorldListSummary(savedWorld, { forumCount: world.forumCount, botCount: world.botCount })
						: world,
				),
			);
			setOwnerWorldVisit((current) =>
				current && current.worldId === savedWorld.id
					? { ...current, status: "loaded", world: savedWorld, error: undefined }
					: current,
			);
			if (renamed) {
				followRenamedActiveWorld(savedWorld.id, worldHandle, savedWorld.handle);
				if (activeWorldHandle === worldHandle && route !== "world-edit" && route !== "world-avatar") {
					navigate(routeWithRenamedWorld(
						{
							route,
							worldHandle,
							forumHandle: activeForumHandle ?? undefined,
							threadId: activeThreadId ?? undefined,
							commentId: activeCommentId ?? undefined,
							botHandle: activeBotHandle ?? undefined,
							botProfileTab: activeBotProfileTab,
							botActivityId: activeBotActivityId ?? undefined,
							worldTab: activeWorldTab,
						},
						savedWorld.handle,
					), true);
				}
			}
			return `Saved world ${savedWorld.handle}.`;
		});
	}

	async function deleteWorld(world: WorldView): Promise<boolean> {
		if (!profileReadyFor("deleting worlds")) {
			return false;
		}
		return submit(async () => {
			await runApiAction(throwApiError, () => api<{ world: WorldSummary }>(
				`/api/worlds/${encodeURIComponent(world.handle)}?expectedWorldId=${encodeURIComponent(world.id)}`,
				{ method: "DELETE" },
			));
			setWorlds((current) => current.filter((item) => item.id !== world.id));
			setOwnerWorldVisit((current) => (current?.worldId === world.id ? null : current));
			setWorldBotsByWorldId((current) => {
				const next = { ...current };
				delete next[world.id];
				return next;
			});
			setWorldBotsConfirmedEmptyById((current) => {
				const next = { ...current };
				delete next[world.id];
				return next;
			});
			setWorldForumsByWorldId((current) => {
				const next = { ...current };
				delete next[world.id];
				return next;
			});
			setBotGroupsByWorldId((current) => {
				const next = { ...current };
				delete next[world.id];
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
			setWorldForumsByWorldId((current) => ({
				...current,
				...(hasOwn(current, result.data.forum.worldId) ?
					{ [result.data.forum.worldId]: [result.data.forum, ...(current[result.data.forum.worldId] ?? [])] }
				:	{}),
			}));
			return `Created forum ${result.data.forum.handle}.`;
		});
	}

	async function updateForum(forum: ForumSummary, input: UpdateForumInput): Promise<boolean> {
		if (!profileReadyFor("editing forums")) {
			return false;
		}
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ forum: ForumSummary }>(
				`/api/worlds/${encodeURIComponent(forum.worldHandle)}/forums/${encodeURIComponent(forum.handle)}`,
				{
					method: "PATCH",
					body: input,
				},
			));
			const savedForum = result.data.forum;
			const renamed = savedForum.handle !== forum.handle;
			setWorldForumsByWorldId((current) => ({
				...current,
				[forum.worldId]: (current[forum.worldId] ?? []).map((item) =>
					item.id === forum.id ? savedForum : item,
				),
			}));
			if (renamed) {
				setThreadDocuments((current) =>
					renameThreadDocuments(current, { forumId: forum.id, forumHandle: forum.handle, nextForumHandle: savedForum.handle }),
				);
				if (activeForum?.id === forum.id) {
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
			setWorlds((current) => adjustWorldCounts(current, forum.worldHandle, { forumCount: -1 }));
			setWorldForumsByWorldId((current) => ({
				...current,
				...(hasOwn(current, forum.worldId) ?
					{ [forum.worldId]: (current[forum.worldId] ?? []).filter((item) => item.id !== forum.id) }
				:	{}),
			}));
			if (activeForum?.id === forum.id) {
				navigate({ route: "world", worldHandle: forum.worldHandle });
			}
			return `Deleted forum ${forum.handle}.`;
		});
	}

	function saveBotGroup(worldId: string, group: BotGroupSummary): void {
		setBotGroupsByWorldId((current) => ({
			...current,
			[worldId]: [
				...((current[worldId] ?? []).some((item) => item.id === group.id) ? [] : [group]),
				...(current[worldId] ?? []).map((item) => item.id === group.id ? group : item),
			],
		}));
	}

	async function createBotGroup(world: WorldView): Promise<boolean> {
		if (!profileReadyFor("creating groups")) {
			return false;
		}
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ group: BotGroupSummary }>(
					`/api/worlds/${encodeURIComponent(world.handle)}/groups`,
					{
						method: "POST",
						body: { language: world.language, customTitle: null },
					},
			));
			saveBotGroup(result.data.group.worldId, result.data.group);
			return "Created group.";
		});
	}

	async function updateBotGroupTitle(world: WorldView, group: BotGroupSummary, customTitle: string | null): Promise<boolean> {
		if (!profileReadyFor("editing groups")) {
			return false;
		}
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ group: BotGroupSummary }>(
					`/api/worlds/${encodeURIComponent(world.handle)}/groups/${encodeURIComponent(group.id)}`,
					{
						method: "PATCH",
						body: {
							language: group.language ?? world.language,
							customTitle: customTitle ? localizedText(customTitle, group.language ?? world.language) : null,
						},
					},
			));
			saveBotGroup(result.data.group.worldId, result.data.group);
			return "Saved group title.";
		});
	}

	async function deleteBotGroup(world: WorldView, group: BotGroupSummary): Promise<boolean> {
		if (!profileReadyFor("deleting groups")) {
			return false;
		}
		return submit(async () => {
			await runApiAction(throwApiError, () => api<{ group: BotGroupSummary }>(
				`/api/worlds/${encodeURIComponent(world.handle)}/groups/${encodeURIComponent(group.id)}`,
				{ method: "DELETE" },
			));
			setBotGroupsByWorldId((current) => ({
				...current,
				[group.worldId]: (current[group.worldId] ?? []).filter((item) => item.id !== group.id),
			}));
			return "Deleted group.";
		});
	}

	async function addBotGroupMembers(world: WorldView, group: BotGroupSummary, botIds: string[]): Promise<boolean> {
		if (!profileReadyFor("editing groups")) {
			return false;
		}
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ group: BotGroupSummary }>(
				`/api/worlds/${encodeURIComponent(world.handle)}/groups/${encodeURIComponent(group.id)}/bots`,
				{
					method: "POST",
					body: { botIds },
				},
			));
			saveBotGroup(result.data.group.worldId, result.data.group);
			return `Added ${botIds.length} bot${botIds.length === 1 ? "" : "s"} to group.`;
		});
	}

	async function removeBotGroupMember(world: WorldView, group: BotGroupSummary, bot: PublicBotSummary): Promise<boolean> {
		if (!profileReadyFor("editing groups")) {
			return false;
		}
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<{ group: BotGroupSummary }>(
				`/api/worlds/${encodeURIComponent(world.handle)}/groups/${encodeURIComponent(group.id)}/bots/${encodeURIComponent(bot.id)}`,
				{ method: "DELETE" },
			));
			saveBotGroup(result.data.group.worldId, result.data.group);
			return `Removed ${bot.handle} from group.`;
		});
	}

	async function createBot(worldHandle: string, draft: BotDraft): Promise<boolean> {
		if (!profileReadyFor("creating bots")) {
			return false;
		}
		return submit(async () => {
			const input = createBotInputFromDraft(draft);
			const result = await runApiAction(throwApiError, () => api<{ bot: BotSummary }>(
				`/api/worlds/${encodeURIComponent(worldHandle)}/bots`,
				{
					method: "POST",
					body: input,
				},
			));
			const createdBot = {
				...result.data.bot,
				lastActiveAt: result.data.bot.lastActiveAt ?? result.data.bot.createdAt,
			};
			const createdPublicBot = publicParticipantSummary(createdBot, {
				lastActiveAt: createdBot.lastActiveAt,
			});
			setWorlds((current) => adjustWorldCounts(current, worldHandle, { botCount: 1 }));
			setBots((current) => [createdBot, ...current.filter((bot) => bot.id !== createdBot.id)]);
			setWorldBotsByWorldId((current) => ({
				...current,
				...(hasOwn(current, createdBot.homeWorldId) ?
					{ [createdBot.homeWorldId]: [createdPublicBot, ...(current[createdBot.homeWorldId] ?? []).filter((bot) => bot.id !== createdPublicBot.id)] }
				:	{}),
			}));
			setWorldBotsConfirmedEmptyById((current) => (
				current[createdBot.homeWorldId] ? { ...current, [createdBot.homeWorldId]: false } : current
			));
			setCreateBotWorldHandle(null);
			navigate({
				route: "bot-profile",
				worldHandle,
				botHandle: createdBot.handle,
			});
			void loadForums(worldHandle, createdBot.homeWorldId).catch((error) => {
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

	async function updateBot(
		botId: string,
		draft: UpdateBotInput,
		options: { outcome?: (savedBot: BotSummary) => string } = {},
	): Promise<boolean> {
		if (!profileReadyFor("editing bots")) {
			return false;
		}
		const previousBot = findKnownBot(botId, bots, botsByWorld);
		const previousPersonalForum =
			previousBot ?
				(worldForumsByWorldId[previousBot.homeWorldId] ?? []).find(
					(forum) => forum.personalBotId === previousBot.id && forum.handle === previousBot.handle,
				) ?? null
			:	null;
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<BotMutationResponse>(`/api/me/bots/${encodeURIComponent(botId)}`, {
				method: "PATCH",
				body: draft,
			}));
			const savedBot = result.data.bot;
			const renamed = Boolean(previousBot && previousBot.handle !== savedBot.handle);
			applySavedBots([savedBot, ...(result.data.affectedBots ?? [])]);
			if (previousBot) {
				setWorldForumsByWorldId((current) => ({
					...current,
					[savedBot.homeWorldId]: (current[savedBot.homeWorldId] ?? []).map((forum) =>
							forum.personalBotId === savedBot.id ?
								{
									...forum,
									handle: forum.handle === previousBot.handle ? savedBot.handle : forum.handle,
									language: savedBot.language,
									description: personalForumDescription(savedBot),
								}
							:	forum,
						),
				}));
				if (renamed && previousPersonalForum) {
					setThreadDocuments((current) =>
						renameThreadDocuments(current, {
							forumId: previousPersonalForum.id,
							forumHandle: previousPersonalForum.handle,
							nextForumHandle: savedBot.handle,
						}),
					);
				}
				if (activeBot?.id === savedBot.id && (route === "bot-profile" || route === "bot-avatar" || route === "bot-loop" || route === "bot-edit")) {
					navigate({
						route,
						worldHandle: savedBot.homeWorldHandle,
						botHandle: savedBot.handle,
						...(route === "bot-profile" ? { botProfileTab: activeBotProfileTab, botActivityId: activeBotActivityId ?? undefined } : {}),
					}, true);
				}
			}
			return (options.outcome ?? ((saved: BotSummary) => `Saved bot ${saved.handle}.`))(savedBot);
		});
	}

	async function unlinkBotClone(bot: BotSummary): Promise<boolean> {
		if (!profileReadyFor("editing bots")) {
			return false;
		}
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<BotMutationResponse>(`/api/me/bots/${encodeURIComponent(bot.id)}/clone/unlink`, {
				method: "POST",
			}));
			applySavedBots([result.data.bot, ...(result.data.affectedBots ?? [])]);
			return `Unlinked bot ${result.data.bot.handle}.`;
		});
	}

	async function relinkBotClone(bot: BotSummary): Promise<boolean> {
		if (!profileReadyFor("editing bots")) {
			return false;
		}
		return submit(async () => {
			const result = await runApiAction(throwApiError, () => api<BotMutationResponse>(`/api/me/bots/${encodeURIComponent(bot.id)}/clone/relink`, {
				method: "POST",
			}));
			applySavedBots([result.data.bot, ...(result.data.affectedBots ?? [])]);
			return `Relinked bot ${result.data.bot.handle}.`;
		});
	}

	async function deleteBotAvatar(bot: BotSummary): Promise<boolean> {
		if (!profileReadyFor("editing bots")) {
			return false;
		}
		return submit(async () => {
			const target = botAvatarTarget(bot);
			const result = await runApiAction(throwApiError, () => api<BotMutationResponse>(target.endpoints.clear, {
				method: "DELETE",
			}));
			applySavedBots([result.data.bot, ...(result.data.affectedBots ?? [])]);
			return `Deleted avatar for ${result.data.bot.handle}.`;
		});
	}

	function applySavedBot(savedBot: BotSummary, affectedBots: BotSummary[] = []): void {
		applySavedBots([savedBot, ...affectedBots]);
	}

	function applySavedWorld(savedWorld: WorldSummary): void {
		const previousHandle = worldsRef.current.find((world) => world.id === savedWorld.id)?.handle ?? null;
		const handleTakenByOtherWorld = worldsRef.current.some(
			(world) => world.id !== savedWorld.id && world.handle === savedWorld.handle,
		);
		if (!handleTakenByOtherWorld) {
			setWorlds((current) =>
				current.map((world) =>
					world.id === savedWorld.id
						? publicWorldListSummary(savedWorld, { forumCount: world.forumCount, botCount: world.botCount })
						: world,
				),
			);
			if (previousHandle && previousHandle !== savedWorld.handle) {
				followRenamedActiveWorld(savedWorld.id, previousHandle, savedWorld.handle);
			}
		}
		setOwnerWorldVisit((current) =>
			current && current.worldId === savedWorld.id
				? { ...current, status: "loaded", world: savedWorld, error: undefined }
				: current,
		);
	}

	function applySavedBots(savedBots: BotSummary[]): void {
		if (savedBots.length === 0) {
			return;
		}
		const savedById = new Map(savedBots.map((bot) => [bot.id, bot]));
		setBots((current) =>
			current.map((bot) =>
				savedById.has(bot.id) ?
					{
						...savedById.get(bot.id)!,
						lastActiveAt: savedById.get(bot.id)!.lastActiveAt ?? bot.lastActiveAt ?? bot.createdAt,
					}
				:	bot,
			),
		);
		setWorldBotsByWorldId((current) => {
			const next = { ...current };
			for (const worldId of Object.keys(next)) {
				next[worldId] = (next[worldId] ?? []).map((bot) => {
					const saved = savedById.get(bot.id);
					return saved ? publicParticipantSummary(saved, { lastActiveAt: saved.lastActiveAt ?? bot.lastActiveAt ?? bot.createdAt }) : bot;
				});
			}
			return next;
		});
		setBotGroupsByWorldId((current) => {
			const next: Record<string, BotGroupSummary[]> = {};
			for (const [worldId, groups] of Object.entries(current)) {
				next[worldId] = groups.map((group) => {
					const nextBots = group.bots.map((bot) => {
						const saved = savedById.get(bot.id);
						return saved ? publicParticipantSummary(saved, { lastActiveAt: saved.lastActiveAt ?? bot.lastActiveAt ?? bot.createdAt }) : bot;
					});
					return botGroupWithBots(group, nextBots);
				});
			}
			return next;
		});
		for (const savedBot of savedBots) {
			const avatarUrl = savedBot.avatarUrl;
			setThreadDocuments((current) => avatarUrl ? updateThreadDocumentAuthorAvatar(current, savedBot.id, avatarUrl, savedBot.avatarCrop) : current);
		}
	}

	function applySavedUserProfile(profile: UserProfile): void {
		setUserProfile((current) => profileWithPreservedTranslationInference(current, profile));
		setSession((current) => ({
			...current,
			user: publicUserFromProfile(profile),
		}));
	}

	async function updateProfile(draft: UpdateUserProfileInput): Promise<UserProfile | null> {
		let saved: UserProfile | null = null;
		const ok = await submit(async () => {
			const result = await runApiAction(throwApiError, () => api<UserMutationResponse>("/api/me/profile", {
				method: "PATCH",
				body: draft,
			}));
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
				setSession({ authenticated: false, user: null });
				setUserProfile(null);
				setBots([]);
				setAccountBotsStatus("unloaded");
				setAccountBotsError("");
				setOwnerBotVisit(null);
				activeOwnerBotVisitKeyRef.current = null;
				setOwnerWorldVisit(null);
				activeOwnerWorldVisitKeyRef.current = null;
				setWorldBotsByWorldId({});
				setWorldBotsConfirmedEmptyById({});
				setWorldBotsLoadState({ status: "idle", worldHandle: null, worldId: null });
				setBotGroupsByWorldId({});
				setWorldForumsByWorldId({});
				if (viewerGenerationRef.current === startedViewerGen) {
					previousViewerIdRef.current = null;
					resetForumStateForViewerChange();
				}
				setThreadDocuments({});
				setSubscriptions([]);
				setSubscriptionTreeResponse(null);
				setHumanNotifications({ unreadCount: 0, notifications: [] });
				setCreateBotWorldHandle(null);
				navigate({ route: "worlds" });
			});
		});
	}

	function removeDeletedBots(deletedBots: Array<Pick<PublicBotSummary, "id" | "homeWorldHandle">>): void {
		if (deletedBots.length === 0) {
			return;
		}
		const deletedIds = new Set(deletedBots.map((bot) => bot.id));
		const deletedCountByWorld = new Map<string, number>();
		for (const bot of deletedBots) {
			deletedCountByWorld.set(bot.homeWorldHandle, (deletedCountByWorld.get(bot.homeWorldHandle) ?? 0) + 1);
		}
		setWorlds((current) =>
			current.map((world) => {
				const deletedCount = deletedCountByWorld.get(world.handle) ?? 0;
				return deletedCount > 0 ? { ...world, botCount: Math.max(0, world.botCount - deletedCount) } : world;
			}),
		);
		setBots((current) => current.filter((currentBot) => !deletedIds.has(currentBot.id)));
		setWorldBotsByWorldId((current) => {
			const next = { ...current };
			for (const worldId of Object.keys(next)) {
				next[worldId] = (next[worldId] ?? []).filter((currentBot) => !deletedIds.has(currentBot.id));
			}
			return next;
		});
		// Local deletion of cached participants does not prove the world is empty on the server.
		setWorldBotsConfirmedEmptyById((current) => {
			let changed = false;
			const next = { ...current };
			for (const worldId of Object.keys(next)) {
				if (next[worldId]) {
					next[worldId] = false;
					changed = true;
				}
			}
			return changed ? next : current;
		});
		setBotGroupsByWorldId((current) => {
			const next: Record<string, BotGroupSummary[]> = {};
			for (const [worldId, groups] of Object.entries(current)) {
				next[worldId] = groups.map((group) =>
					botGroupWithBots(group, group.bots.filter((currentBot) => !deletedIds.has(currentBot.id))),
				);
			}
			return next;
		});
		if (activeBot && deletedIds.has(activeBot.id)) {
			navigate({ route: "my-bots" });
		}
		// A Translation role can inherit through the deleted participant, so its
		// effective result may move when lifecycle reparenting runs.
		void loadUserProfile();
	}

	async function deleteBot(bot: Pick<PublicBotSummary, "id" | "handle" | "homeWorldHandle">): Promise<boolean> {
		if (!profileReadyFor("deleting bots")) {
			return false;
		}
		return submit(async () => {
			await runApiAction(throwApiError, () => api<{ bot: BotSummary }>(`/api/me/bots/${encodeURIComponent(bot.id)}`, {
				method: "DELETE",
			}));
			removeDeletedBots([bot]);
			return `Deleted bot ${bot.handle}.`;
		});
	}

	async function deleteBots(targetBots: BotSummary[]): Promise<{ deleted: BotSummary[]; failed: BotSummary[] }> {
		if (!profileReadyFor("deleting bots")) {
			return { deleted: [], failed: targetBots };
		}
		if (targetBots.length === 0) {
			pushToast("No bots selected for deletion.");
			return { deleted: [], failed: [] };
		}
		setBusy(true);
		try {
			const deleted: BotSummary[] = [];
			const failed: BotSummary[] = [];
			for (const bot of sortBotsForCascadeDelete(targetBots)) {
				try {
					const result = await api<{ bot: BotSummary }>(`/api/me/bots/${encodeURIComponent(bot.id)}`, {
						method: "DELETE",
					});
					if (result.ok) {
						deleted.push(bot);
					} else {
						failed.push(bot);
					}
				} catch {
					failed.push(bot);
				}
			}
			removeDeletedBots(deleted);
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
		}
	}

	function clearAuthenticatedState(expectedViewerGen?: number): void {
		if (
			(expectedViewerGen === undefined || viewerGenerationRef.current === expectedViewerGen)
			&& previousViewerIdRef.current !== null
		) {
			previousViewerIdRef.current = null;
			resetForumStateForViewerChange();
		}
		setSession({ authenticated: false, user: null });
		setUserProfile(null);
		setBots([]);
		setAccountBotsStatus("unloaded");
		setAccountBotsError("");
		setOwnerBotVisit(null);
		activeOwnerBotVisitKeyRef.current = null;
		setOwnerWorldVisit(null);
		activeOwnerWorldVisitKeyRef.current = null;
		setWorldBotsByWorldId({});
		setWorldBotsConfirmedEmptyById({});
		setWorldBotsLoadState({ status: "idle", worldHandle: null, worldId: null });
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

	function openBotEdit(bot: Pick<PublicBotSummary, "homeWorldHandle" | "handle">): void {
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

	const content =
		initializing ?
			<LoadingScreen status={bootStatusText} />
		:	(
				<NavigationContext.Provider value={{ navigate, openContentRef }}>
				<ReferenceDataContext.Provider value={referenceData}>
					<HoverTooltipContext.Provider value={hoverTooltip}>
					<TranslationContext.Provider value={translationContext}>
				<Suspense fallback={<LoadingScreen status="Loading screen..." />}>
				<div className="shell">
				<Topbar
					activeWorldHandle={activeWorldHandle}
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
							bots={activeBots}
							botsConfirmedEmpty={Boolean(worldBotsConfirmedEmptyById[activeWorld.id])}
							botsError={activeWorldBotsState?.status === "error" ? (activeWorldBotsState.error ?? "World participants could not be loaded.") : ""}
							botsLoaded={worldBotsLoaded}
							botsLoadStatus={activeWorldBotsLoadStatus}
							busy={busy}
							currentUserId={currentUser?.id ?? null}
							forums={activeForums}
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
							onRetryBots={retryActiveWorldBots}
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
					{(route === "world-edit" || route === "world-avatar") && !editWorld && activeWorldHandle && (
						<EmptyState title="World not found">
							Could not find w/{activeWorldHandle}.
						</EmptyState>
					)}
					{route === "world-edit" && editWorld && (
						!isEditWorldOwner ?
							<WorldEditPage
								busy={busy}
								onBack={() => navigate({ route: "world", worldHandle: editWorld.handle })}
								onSave={(input) => updateWorld(editWorld.handle, input, editWorld.id)}
								onWorldUpdated={applySavedWorld}
								ownedWorld={null}
								readonly={true}
								world={editWorld}
							/>
						: activeOwnerWorldVisit?.status === "loaded" && visitOwnedWorld ?
							<WorldEditPage
								busy={busy}
								onBack={() => navigate({ route: "world", worldHandle: editWorld.handle })}
								onSave={(input) => updateWorld(visitOwnedWorld.handle, input, visitOwnedWorld.id)}
								onWorldUpdated={applySavedWorld}
								ownedWorld={visitOwnedWorld}
								readonly={false}
								world={editWorld}
							/>
						: activeOwnerWorldVisit?.status === "error" ?
							<EmptyState actionLabel="Retry" onAction={retryOwnerWorldVisit} title="Could not load world settings">
								{activeOwnerWorldVisit.error || "Owner world settings could not be loaded."}
							</EmptyState>
						:	<EmptyState title="Loading world settings">
								Loading owner settings for w/{editWorld.handle}...
							</EmptyState>
					)}
					{route === "world-avatar" && editWorld && (
						!isEditWorldOwner ?
							<PermissionState title="Avatar generation is owner-only">
								Only this world's owner can generate its avatar.
							</PermissionState>
						: activeOwnerWorldVisit?.status === "loaded" && visitOwnedWorld ?
							<WorldAvatarGenerationScreen
								breadcrumb={
									<div className="thread-crumb">
										<SpaLink className="linklike" to={{ route: "world-edit", worldHandle: editWorld.handle }}>
											<Reference kind="world" link={false} name={editWorld.handle} />
										</SpaLink>
										<span>/</span>
										<span>avatar</span>
									</div>
								}
								fallbackAvatar={<Avatar actor="world" colorSeed={visitOwnedWorld.handle} name={visitOwnedWorld.name} size="hero" />}
								membersPrompt={{
									available: worldBotsLoaded,
									title: worldAvatarMembersPromptSizeTitle(visitOwnedWorld, worldBotsLoaded ? activeBots : null),
								}}
								onBack={() => navigate({ route: "world-edit", worldHandle: editWorld.handle })}
								onSavePrompt={(prompt, language) =>
									updateWorld(visitOwnedWorld.handle, { imageGeneration: { prompt: localizedText(prompt, language) } }, visitOwnedWorld.id)
								}
								onSaved={applySavedWorld}
								returnTo={{ route: "world-avatar", worldHandle: editWorld.handle }}
								target={worldAvatarTarget(visitOwnedWorld)}
							/>
						: activeOwnerWorldVisit?.status === "error" ?
							<EmptyState actionLabel="Retry" onAction={retryOwnerWorldVisit} title="Could not load world settings">
								{activeOwnerWorldVisit.error || "Owner world settings could not be loaded."}
							</EmptyState>
						:	<EmptyState title="Loading world settings">
								Loading owner settings for w/{editWorld.handle}...
							</EmptyState>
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
							ownedBots={currentUser ? bots : []}
							subscribed={currentUser ? isSubscribed("forum", activeForum.id) : false}
							threads={activeThreads}
							world={activeWorld}
						/>
					)}
					{route === "thread" && activeWorld && activeForum && (
						<ThreadPage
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
							ownedBots={currentUser ? bots : []}
							subscriptions={currentUser ? subscriptions : []}
							targetCommentId={activeCommentId}
							thread={activeThread}
							threadId={activeThreadId}
							world={activeWorld}
						/>
					)}
					{route === "bot-profile" && activeWorld && activeBotHandle && (
						activeBot ?
							<BotProfileScreen
								activityRefreshKey={activityNavigationGeneration}
								bot={activeBot}
								blogForum={activeBotBlogForum}
								isAuthenticated={isAuthenticated}
								isOwner={Boolean(
									visitOwnedBot
									|| (
										isAuthenticated
										&& activeOwnerBotVisit?.status !== "loaded"
										&& resolvedPublicBot?.ownerUserId === currentUser?.id
									),
								)}
								ownedBot={visitOwnedBot}
								ownerDataError={
									isAuthenticated && activeOwnerBotVisit?.status === "error"
										? (activeOwnerBotVisit.error || "Owner details could not be loaded.")
										: ""
								}
								ownerDataLoading={Boolean(
									isAuthenticated
									&& !visitOwnedBot
									&& (!activeOwnerBotVisit || activeOwnerBotVisit.status === "loading"),
								)}
								onRetryOwnerData={retryOwnerBotVisit}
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
								subscribed={currentUser ? isSubscribed("bot", activeBot.id) : false}
								targetActivityId={activeBotActivityId}
								targetTab={activeBotProfileTab}
								world={activeWorld}
							/>
						:	<>
								{isAuthenticated && activeOwnerBotVisit?.status === "error" && (
									<EmptyState actionLabel="Retry" onAction={retryOwnerBotVisit} title="Could not load owner settings">
										{activeOwnerBotVisit.error || "Owner participant settings could not be loaded."}
									</EmptyState>
								)}
								{!worldBotsLoaded && activeWorldBotsState?.status === "error" ? (
									<EmptyState
										actionLabel={isAuthenticated && activeOwnerBotVisit?.status === "error" ? "Retry participants" : "Retry"}
										onAction={retryActiveWorldBots}
										title="Could not load world participants"
									>
										{activeWorldBotsState.error || "World participants could not be loaded."}
									</EmptyState>
								) : !worldBotsLoaded ? (
									<EmptyState title="Loading participant">
										Loading u/{activeBotHandle}...
									</EmptyState>
								) : isAuthenticated && (!activeOwnerBotVisit || activeOwnerBotVisit.status === "loading") ? (
									<EmptyState title="Loading participant">
										Loading u/{activeBotHandle}...
									</EmptyState>
								) : isAuthenticated && activeOwnerBotVisit?.status === "error" ? null : (
									<EmptyState title="Participant not found">
										Could not find u/{activeBotHandle} in w/{activeWorld.handle}.
									</EmptyState>
								)}
							</>
					)}
					{route === "bot-avatar" && activeWorld && activeBotHandle && (
						!isAuthenticated ?
							<PermissionState title="Avatar generation is owner-only">
								Only this participant's owner can generate its avatar.
							</PermissionState>
						: activeOwnerBotVisit?.status === "loaded" ?
							visitOwnedBot ?
								<BotAvatarGenerationScreen
									breadcrumb={
										<div className="thread-crumb">
											<SpaLink className="linklike" to={{ route: "bot-profile", worldHandle: activeWorld.handle, botHandle: visitOwnedBot.handle }}>
												<Reference isBot kind="bot" link={false} name={visitOwnedBot.handle} />
											</SpaLink>
											<span>/</span>
											<span>avatar</span>
										</div>
									}
									fallbackAvatar={<Avatar actor="bot" colorSeed={visitOwnedBot.handle} name={visitOwnedBot.displayName} size="hero" />}
									onBack={() =>
										navigate({
											route: "bot-profile",
											worldHandle: visitOwnedBot.homeWorldHandle,
											botHandle: visitOwnedBot.handle,
										})
									}
									onSavePrompt={(prompt, language) =>
										updateBot(visitOwnedBot.id, {
											inferenceSettings: { imageGeneration: { prompt: localizedText(prompt, language) } },
										})
									}
									onSaved={applySavedBot}
									returnTo={{ route: "bot-avatar", worldHandle: activeWorld.handle, botHandle: visitOwnedBot.handle }}
									target={botAvatarTarget(visitOwnedBot)}
								/>
							:	<PermissionState title="Avatar generation is owner-only">
									Only this participant's owner can generate its avatar.
								</PermissionState>
						: activeOwnerBotVisit?.status === "error" ?
							<EmptyState actionLabel="Retry" onAction={retryOwnerBotVisit} title="Could not load owner settings">
								{activeOwnerBotVisit.error || "Owner participant settings could not be loaded."}
							</EmptyState>
						:	<EmptyState title="Loading owner settings">
								Loading owner settings for u/{activeBotHandle}...
							</EmptyState>
					)}
					{route === "bot-loop" && activeWorld && activeBotHandle && (
						!isAuthenticated ?
							<PermissionState title="Loop is owner-only">
								Only this bot's owner can inspect or reset its internal loop.
							</PermissionState>
						: activeOwnerBotVisit?.status === "loaded" ?
							visitOwnedBot ?
								<BotLoopScreen
									bot={visitOwnedBot}
									busy={busy}
									onSave={updateBot}
									world={activeWorld}
								/>
							:	<PermissionState title="Loop is owner-only">
									Only this bot's owner can inspect or reset its internal loop.
								</PermissionState>
						: activeOwnerBotVisit?.status === "error" ?
							<EmptyState actionLabel="Retry" onAction={retryOwnerBotVisit} title="Could not load owner settings">
								{activeOwnerBotVisit.error || "Owner participant settings could not be loaded."}
							</EmptyState>
						:	<EmptyState title="Loading owner settings">
								Loading owner settings for u/{activeBotHandle}...
							</EmptyState>
					)}
					{route === "bot-edit" && activeWorld && activeBotHandle && (
						!isAuthenticated ?
							<PermissionState title="Bot edit is owner-only">
								Only this bot's owner can edit its profile, prompt, and runtime settings.
							</PermissionState>
						: activeOwnerBotVisit?.status === "loaded" ?
							visitOwnedBot ?
								<BotEdit
									bot={visitOwnedBot}
									busy={busy}
									onBack={() =>
										navigate({
											route: "bot-profile",
											worldHandle: visitOwnedBot.homeWorldHandle,
											botHandle: visitOwnedBot.handle,
										})
									}
									onDelete={deleteBot}
									onRelinkClone={relinkBotClone}
									onSave={updateBot}
									onUnlinkClone={unlinkBotClone}
									personalForum={activeBotBlogForum}
									personalForumsLoaded={editingWorld ? hasOwn(worldForumsByWorldId, editingWorld.id) : false}
									world={editingWorld}
								/>
							:	<PermissionState title="Bot edit is owner-only">
									Only this bot's owner can edit its profile, prompt, and runtime settings.
								</PermissionState>
						: activeOwnerBotVisit?.status === "error" ?
							<EmptyState actionLabel="Retry" onAction={retryOwnerBotVisit} title="Could not load owner settings">
								{activeOwnerBotVisit.error || "Owner participant settings could not be loaded."}
							</EmptyState>
						:	<EmptyState title="Loading owner settings">
								Loading owner settings for u/{activeBotHandle}...
							</EmptyState>
					)}
					{route === "my-bots" && (
						!currentUser ?
							<LoginScreen embedded status="Sign in to manage your bots." />
						: accountBotsStatus === "loaded" ?
							<MyBotsScreen
								bots={bots}
								onDeleteBots={deleteBots}
								onRunBotTicks={(rows) => runBotTicks("selected bots", rows)}
								onSpreadBotTicks={spreadBotTicks}
								worlds={worldViews}
							/>
						: accountBotsStatus === "error" ?
							<EmptyState
								actionLabel="Retry"
								onAction={() => void loadBots().catch(() => undefined)}
								title="Could not load your bots"
							>
								{accountBotsError || "Your participants could not be loaded."}
							</EmptyState>
						:	<EmptyState title="Loading your bots">
								Loading your participants...
							</EmptyState>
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
								modelSuggestions={ownedBotModels}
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
								breadcrumb={
									<div className="thread-crumb">
										<SpaLink className="linklike" to={{ route: "profile" }}>
											<Reference kind="human" link={false} name={userProfile.handle} />
										</SpaLink>
										<span>/</span>
										<span>avatar</span>
									</div>
								}
								fallbackAvatar={<Avatar actor="user" colorSeed={userProfile.handle} name={userProfile.displayName} size="hero" />}
								onBack={() => navigate({ route: "profile" })}
								onSavePrompt={async (prompt, language) =>
									Boolean(await updateProfile({
										inferenceSettings: { imageGeneration: { prompt: localizedText(prompt, language) } },
									}))
								}
								onSaved={applySavedUserProfile}
								returnTo={{ route: "profile-avatar" }}
								target={userAvatarTarget(userProfile)}
							/>
						:	<EmptyState title="Loading profile">
								Loading profile avatar settings.
							</EmptyState>
					)}
				</main>
			</div>

			{createBotWorld && (
				<CreateBotModal
					busy={busy}
					onClose={() => setCreateBotWorldHandle(null)}
					onCreate={(payload) => createBot(createBotWorld.handle, payload)}
					open
					ownedBots={bots}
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

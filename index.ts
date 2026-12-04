import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Registers OmniRoute (https://github.com/diegosouzapw/OmniRoute) as a model
 * provider in the Pi coding agent. A standard local OmniRoute install serves:
 *
 *   Dashboard:   http://localhost:20128/
 *   OpenAI API:  http://localhost:20128/v1
 *   Models list: GET /v1/models
 *
 * The `default` profile registers provider `omniroute`. Extra servers are
 * named profiles ("aliases"): alias `work` registers provider
 * `omniroute-work`, with its own endpoint, key and model list. Endpoints live
 * in `<agentDir>/omniroute.json`; keys stay in Pi's auth store.
 *
 * Environment (default profile only):
 *   OMNIROUTE_BASE_URL  override the endpoint (default http://localhost:20128/v1)
 *   OMNIROUTE_API_KEY   API key from the OmniRoute dashboard (Dashboard → API Keys)
 */

const PROVIDER_ID = "omniroute";
const DEFAULT_URL = "http://localhost:20128/v1";
const STATE_FILE = "omniroute.json";
const PROBE_TIMEOUT_MS = 8_000;
/*
 * Gateways can advertise an output budget close to the context window; Pi then
 * asks for `contextWindow - input` completion tokens and an upstream with a
 * smaller real limit rejects the request with 400. Clamp the advertised output.
 */
const MAX_OUTPUT_CEILING = 131_072;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const PI_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** Levels Pi offers by default; xhigh and max are opt-in and only offered when mapped. */
const DEFAULT_ON_LEVELS = new Set(["minimal", "low", "medium", "high"]);

const validAlias = /^[a-z][a-z0-9-]{0,31}$/;
const providerId = (alias: string) => (alias === "default" ? PROVIDER_ID : `${PROVIDER_ID}-${alias}`);

/**
 * Trim and drop trailing slashes. A bare origin such as the dashboard URL
 * `http://localhost:20128` gets OmniRoute's `/v1` API path appended; any other
 * path (a reverse-proxy mount, an explicit `/v1`) is kept as given.
 */
function normalize(input: string): string {
	let url = input.trim();
	while (url.endsWith("/")) url = url.slice(0, -1);
	try {
		const parsed = new URL(url);
		if (parsed.pathname === "/" || parsed.pathname === "") return `${url}/v1`;
	} catch {
		// Invalid URLs are rejected by isHttpUrl().
	}
	return url;
}

function isHttpUrl(value: string): boolean {
	try {
		const { protocol, host } = new URL(value);
		return (protocol === "http:" || protocol === "https:") && host.length > 0;
	} catch {
		return false;
	}
}

const dashboardUrl = (apiUrl: string) => apiUrl.replace(/\/v1$/, "");

type State = { baseUrl?: string; profiles?: Record<string, { baseUrl: string }> };

/** One row of OmniRoute's GET /v1/models catalog (fields this plugin reads). */
interface OmniRouteModel {
	id: string;
	name?: string;
	owned_by?: string;
	/** Catalog surface; rows without it are chat models. */
	type?: string;
	context_length?: number;
	max_input_tokens?: number;
	max_output_tokens?: number;
	input_modalities?: string[];
	capabilities?: {
		tool_calling?: boolean;
		reasoning?: boolean;
		thinking?: boolean;
		vision?: boolean;
		effort_tiers?: string[];
	};
	/** USD per 1M tokens in the numeric fields. */
	pricing?: { input?: number; output?: number; cached?: number; cache_creation?: number };
}

const positive = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
const price = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

/** Map OmniRoute's per-model metadata onto Pi's chat-model config. */
function toPiModel(m: OmniRouteModel): ProviderModelConfig {
	const caps = m.capabilities ?? {};
	const contextWindow = positive(m.context_length) ?? positive(m.max_input_tokens) ?? DEFAULT_CONTEXT_WINDOW;
	const maxTokens = Math.min(positive(m.max_output_tokens) ?? Math.min(16_384, contextWindow), MAX_OUTPUT_CEILING);
	const vision = caps.vision === true || (Array.isArray(m.input_modalities) && m.input_modalities.includes("image"));
	const reasoning = caps.reasoning === true || caps.thinking === true;

	const model: ProviderModelConfig = {
		id: m.id,
		name: typeof m.name === "string" && m.name ? m.name : m.id,
		reasoning,
		input: vision ? ["text", "image"] : ["text"],
		contextWindow,
		maxTokens,
		cost: {
			input: price(m.pricing?.input),
			output: price(m.pricing?.output),
			cacheRead: price(m.pricing?.cached),
			cacheWrite: price(m.pricing?.cache_creation),
		},
	};

	// OmniRoute declares the reasoning-effort tiers it accepts per model. Offer
	// exactly those in Pi; leave Pi's defaults alone when none match its levels.
	const tiers = Array.isArray(caps.effort_tiers) ? caps.effort_tiers.filter((t) => typeof t === "string") : [];
	if (reasoning && PI_THINKING_LEVELS.some((level) => tiers.includes(level))) {
		const map: Record<string, string | null> = {};
		for (const level of PI_THINKING_LEVELS) {
			if (tiers.includes(level)) map[level] = level;
			else if (DEFAULT_ON_LEVELS.has(level)) map[level] = null;
		}
		(model as { thinkingLevelMap?: Record<string, string | null> }).thinkingLevelMap = map;
	}
	return model;
}

async function discover(url: string, key?: string, signal?: AbortSignal): Promise<ProviderModelConfig[]> {
	const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
	const response = await fetch(`${url}/models`, {
		headers: { Accept: "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	});
	if (response.status === 401 || response.status === 403) {
		throw new Error(`OmniRoute rejected the API key (HTTP ${response.status})`);
	}
	if (!response.ok) throw new Error(`OmniRoute /models: HTTP ${response.status}`);
	const body = (await response.json()) as { data?: unknown; error?: unknown };
	if (!Array.isArray(body?.data)) {
		const error = body?.error;
		const message = typeof error === "string" ? error : (error as { message?: string } | undefined)?.message;
		throw new Error(message || "Unexpected /models response");
	}
	// /v1/models also lists embedding, image, audio, rerank, ... rows; Pi only
	// drives chat models, so keep rows whose `type` is absent or "chat".
	const seen = new Set<string>();
	const models: ProviderModelConfig[] = [];
	for (const row of body.data as OmniRouteModel[]) {
		if (!row || typeof row.id !== "string" || !row.id || seen.has(row.id)) continue;
		if (row.type !== undefined && row.type !== "chat") continue;
		seen.add(row.id);
		models.push(toPiModel(row));
	}
	return models;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default async function omniRouteProvider(pi: ExtensionAPI) {
	const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
	const statePath = join(agentDir, STATE_FILE);

	const load = (): State => {
		try {
			const value = JSON.parse(readFileSync(statePath, "utf8"));
			return value && typeof value === "object" && !Array.isArray(value) ? value : {};
		} catch {
			return {};
		}
	};
	const save = (state: State) => {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(statePath, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
	};

	const state = load();
	const profiles: Record<string, string> = {};
	for (const [alias, entry] of Object.entries(state.profiles ?? {})) {
		if (alias !== "default" && validAlias.test(alias) && typeof entry?.baseUrl === "string" && isHttpUrl(normalize(entry.baseUrl))) {
			profiles[alias] = normalize(entry.baseUrl);
		}
	}
	const envUrl = process.env.OMNIROUTE_BASE_URL ? normalize(process.env.OMNIROUTE_BASE_URL) : undefined;
	let baseUrl = envUrl || normalize(state.baseUrl || DEFAULT_URL);
	const urls = (): Record<string, string> => ({ default: baseUrl, ...profiles });

	/** Keys entered via /login this session, then Pi's stored credential. */
	const sessionKeys: Record<string, string | undefined> = {};
	const storedKey = (alias: string): string | undefined => {
		try {
			const auth = JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf8")) as Record<string, { key?: string; access?: string }>;
			const entry = auth[providerId(alias)];
			return entry?.access || entry?.key || undefined;
		} catch {
			return undefined;
		}
	};
	const keyFor = (alias: string): string | undefined =>
		sessionKeys[alias] || storedKey(alias) || (alias === "default" ? process.env.OMNIROUTE_API_KEY || undefined : undefined);

	/** Last successfully discovered list per alias, served during Pi's offline refresh phase. */
	const known: Record<string, ProviderModelConfig[]> = {};

	type LoginCallbacks = {
		onAuth: (info: { url: string; instructions?: string }) => void;
		onPrompt: (prompt: { message: string; placeholder?: string; allowEmpty?: boolean }) => Promise<string>;
		onProgress?: (message: string) => void;
		signal?: AbortSignal;
	};
	type Credentials = { access: string; refresh: string; expires: number };

	function register(alias: string, models: ProviderModelConfig[]): void {
		known[alias] = models;
		const label = alias === "default" ? "OmniRoute" : `OmniRoute (${alias})`;
		pi.registerProvider(providerId(alias), {
			name: label,
			baseUrl: urls()[alias],
			api: "openai-completions",
			// Used only when no /login credential is stored for the default profile.
			...(alias === "default" ? { apiKey: "$OMNIROUTE_API_KEY" } : {}),
			authHeader: true,
			models,
			oauth: {
				name: label,
				async login({ onAuth, onPrompt, onProgress, signal }: LoginCallbacks): Promise<Credentials> {
					const current = urls()[alias];
					onAuth({ url: dashboardUrl(current), instructions: "Create or copy an API key in the OmniRoute dashboard (API Keys)." });
					let endpoint = current;
					if (alias === "default") {
						const input = (await onPrompt({ message: "OmniRoute API endpoint (empty to keep current)", placeholder: current, allowEmpty: true })).trim();
						if (input) {
							endpoint = normalize(input);
							if (!isHttpUrl(endpoint)) throw new Error(`Not an http(s) URL: ${input}`);
							if (envUrl && envUrl !== endpoint) throw new Error("OMNIROUTE_BASE_URL is set; unset it before changing the endpoint.");
						}
					}
					const key = (await onPrompt({ message: `OmniRoute API key for ${alias === "default" ? PROVIDER_ID : alias} (${endpoint})`, placeholder: "sk-…" })).trim();
					if (!key) throw new Error("API key required");
					onProgress?.(`Checking ${endpoint}…`);
					const models = await discover(endpoint, key, signal);
					if (alias === "default" && endpoint !== baseUrl) {
						if (!envUrl) save({ ...load(), baseUrl: endpoint });
						baseUrl = endpoint;
					}
					sessionKeys[alias] = key;
					register(alias, models);
					return { access: key, refresh: key, expires: Number.MAX_SAFE_INTEGER };
				},
				async refreshToken(credentials: Credentials) {
					return credentials; // Static API key: nothing to refresh.
				},
				getApiKey(credentials: Credentials) {
					return credentials.access;
				},
			},
			refreshModels: async (context) => {
				// Pi runs an offline cache-restore phase before every network refresh;
				// answering it with an empty list would wipe the catalog.
				if (!context.allowNetwork) return known[alias] ?? [];
				const credential = context.credential as { key?: string; access?: string } | undefined;
				const key = credential?.access || credential?.key || keyFor(alias);
				const models = await discover(urls()[alias], key, context.signal);
				known[alias] = models;
				return models;
			},
		});
	}

	// Register every profile first so /login works even when a server is down
	// or no key exists yet, then fill in model lists from live discovery.
	for (const alias of Object.keys(urls())) register(alias, []);
	await Promise.all(
		Object.entries(urls()).map(async ([alias, url]) => {
			try {
				register(alias, await discover(url, keyFor(alias)));
			} catch {
				// Offline or unauthenticated: keep /login available.
			}
		}),
	);

	const ACTIONS = ["List", "Add", "Update endpoint", "Remove", "Check"] as const;
	type Action = (typeof ACTIONS)[number];
	const ARG_ACTIONS: Record<string, Action> = { list: "List", add: "Add", update: "Update endpoint", remove: "Remove", check: "Check" };

	pi.registerCommand("omniroute", {
		description: "Manage OmniRoute profiles (aliases) and check connectivity",
		handler: async (args, ctx) => {
			const [verb, target] = String(args ?? "").trim().split(/\s+/);
			const action = ARG_ACTIONS[verb?.toLowerCase() ?? ""] ?? (await ctx.ui.select("OmniRoute profiles", [...ACTIONS]));
			if (!action) return;

			if (action === "List") {
				ctx.ui.notify(Object.entries(urls()).map(([a, u]) => `${a}: ${u} → ${providerId(a)} (${known[a]?.length ?? 0} models)`).join("\n"), "info");
				return;
			}

			if (action === "Add") {
				const alias = (target ?? (await ctx.ui.input("Profile alias (lowercase letters, digits, hyphens)", "work")))?.trim();
				if (!alias) return;
				if (alias === "default" || !validAlias.test(alias) || profiles[alias]) {
					ctx.ui.notify(`Invalid or existing alias: ${alias}`, "error");
					return;
				}
				const url = normalize((await ctx.ui.input("OmniRoute API endpoint", DEFAULT_URL)) || "");
				if (!isHttpUrl(url)) {
					ctx.ui.notify("Invalid http(s) endpoint", "error");
					return;
				}
				profiles[alias] = url;
				try {
					const next = load();
					next.profiles = { ...next.profiles, [alias]: { baseUrl: url } };
					save(next);
				} catch (error) {
					delete profiles[alias];
					ctx.ui.notify(errorText(error), "error");
					return;
				}
				register(alias, []);
				ctx.ui.notify(`Added ${providerId(alias)} at ${url}. Run /login ${providerId(alias)} to save its key.`, "info");
				return;
			}

			const alias = target && urls()[target] ? target : await ctx.ui.select("Profile", Object.keys(urls()));
			if (!alias) return;

			if (action === "Remove") {
				if (alias === "default") {
					ctx.ui.notify("The default profile cannot be removed", "error");
					return;
				}
				if (!(await ctx.ui.confirm("Remove profile", `Remove ${alias}? Its saved key remains until /logout ${providerId(alias)}.`))) return;
				const next = load();
				if (next.profiles) delete next.profiles[alias];
				save(next);
				delete profiles[alias];
				delete sessionKeys[alias];
				delete known[alias];
				pi.unregisterProvider(providerId(alias));
				ctx.ui.notify(`Removed ${alias}. Run /logout ${providerId(alias)} to clear its saved key.`, "info");
				return;
			}

			if (action === "Update endpoint") {
				const url = normalize((await ctx.ui.input("New OmniRoute API endpoint", urls()[alias])) || "");
				if (!isHttpUrl(url)) {
					ctx.ui.notify("Invalid http(s) endpoint", "error");
					return;
				}
				if (alias === "default" && envUrl && envUrl !== url) {
					ctx.ui.notify("Unset OMNIROUTE_BASE_URL first", "error");
					return;
				}
				const next = load();
				if (alias === "default") next.baseUrl = url;
				else next.profiles = { ...next.profiles, [alias]: { baseUrl: url } };
				save(next);
				if (alias === "default") baseUrl = url;
				else profiles[alias] = url;
				try {
					register(alias, await discover(url, keyFor(alias)));
					ctx.ui.notify(`Updated ${providerId(alias)}: ${known[alias].length} models at ${url}`, "info");
				} catch (error) {
					register(alias, []);
					ctx.ui.notify(`Updated ${providerId(alias)}; probe failed: ${errorText(error)}. Run /login ${providerId(alias)} if it needs a new key.`, "warning");
				}
				return;
			}

			// Check
			try {
				const models = await discover(urls()[alias], keyFor(alias));
				register(alias, models);
				ctx.ui.notify(`${providerId(alias)}: ${models.length} models at ${urls()[alias]}. Select with /model ${providerId(alias)}/<id>`, "info");
			} catch (error) {
				ctx.ui.notify(`${providerId(alias)} at ${urls()[alias]}: ${errorText(error)}`, "error");
			}
		},
	});
}

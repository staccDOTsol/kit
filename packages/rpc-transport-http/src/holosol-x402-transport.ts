import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError } from '@solana/errors';
import type { RpcTransport } from '@solana/rpc-spec';
import { parseJsonWithBigInts, type RpcResponse, stringifyJsonWithBigInts } from '@solana/rpc-spec-types';
import type Dispatcher from 'undici-types/dispatcher';

import type { HttpTransportConfig } from './http-transport-config';
import { assertIsAllowedHttpRequestHeaders, normalizeHeaders } from './http-transport-headers';
import { isSolanaRequest } from './is-solana-request';

export const HOLOSOL_MAINNET_RPC = 'https://holosol.xyz/rpc';
export const HOLOSOL_X402_VERSION = 2;
export const HOLOSOL_PAYMENT_REQUIRED_HEADER = 'PAYMENT-REQUIRED';
export const HOLOSOL_PAYMENT_SIGNATURE_HEADER = 'PAYMENT-SIGNATURE';
export const HOLOSOL_PAYMENT_RESPONSE_HEADER = 'PAYMENT-RESPONSE';

/**
 * Default mainnet x402 v2 facilitators offering 0 SOL gas settlement on Solana
 * via `extra.feePayer` (PayAI, Kobaru, Ultravioleta).
 */
export const HOLOSOL_PREFERRED_FACILITATORS = [
    'https://facilitator.payai.network',
    'https://facilitator.kobaru.io',
    'https://facilitator.ultravioletadao.xyz',
] as const;

export type HolosolPaymentRequirements = Readonly<{
    amount: string;
    asset: string;
    extra?: Readonly<Record<string, unknown>>;
    maxTimeoutSeconds: number;
    network: string;
    payTo: string;
    scheme: string;
}>;

export type HolosolPaymentResource = Readonly<{
    description?: string;
    mimeType?: string;
    serviceName?: string;
    tags?: readonly string[];
    url: string;
}>;

export type HolosolPaymentRequired = Readonly<{
    accepts: readonly HolosolPaymentRequirements[];
    error?: string;
    extensions?: Readonly<Record<string, unknown>>;
    resource?: HolosolPaymentResource;
    x402Version: number;
}>;

export type HolosolPaymentPayload = Readonly<{
    accepted: HolosolPaymentRequirements;
    extensions?: Readonly<Record<string, unknown>>;
    payload: Readonly<Record<string, unknown>>;
    resource?: HolosolPaymentResource;
    x402Version: number;
}>;

export type HolosolPaymentResponse = Readonly<{
    creditsCharged?: number;
    creditsRemaining?: number;
    errorReason?: string;
    network?: string;
    payer?: string;
    sessionToken?: string;
    success: boolean;
    transaction?: string;
}>;

export type HolosolPaymentMetrics = Readonly<{
    actualCredits: number;
    creditsRemaining?: number;
    execUs: number;
}>;

export type HolosolPaymentPayHandler = (
    required: HolosolPaymentRequired,
    selectedRequirement: HolosolPaymentRequirements,
) => HolosolPaymentPayload | Promise<HolosolPaymentPayload>;

export type HolosolRequirementSelectorOptions = Readonly<{
    /** Optional hard cap on atomic `amount` accepted before invoking `payHandler` */
    maxAmount?: bigint | number | string;
    /** Prefer 0 SOL gas rails advertising `extra.feePayer` (defaults to `true`) */
    preferGasless?: boolean;
    /** Ordered facilitator URLs or substrings to prefer (defaults to PayAI, Kobaru, Ultravioleta) */
    preferredFacilitators?: readonly string[];
    /** Optional CAIP-2 network allowlist */
    preferredNetworks?: readonly string[];
    /** Optional scheme allowlist */
    preferredSchemes?: readonly string[];
}>;

export type HolosolRpcTransportConfig = HolosolRequirementSelectorOptions &
    Omit<HttpTransportConfig, 'url'> &
    Readonly<{
        /** Optional dApp identifier attached as `?app=<appId>` when not already present */
        appId?: string;
        /** Optional custom fetch implementation (defaults to `globalThis.fetch`) */
        fetch?: typeof globalThis.fetch;
        /** Optional hook fired whenever HTTP 402 is received and decoded */
        onPaymentRequired?: (required: HolosolPaymentRequired, selectedRequirement: HolosolPaymentRequirements) => void;
        /** Optional hook fired whenever `PAYMENT-RESPONSE` is returned */
        onPaymentResponse?: (response: HolosolPaymentResponse, metrics: HolosolPaymentMetrics) => void;
        /** Async callback invoked on HTTP 402 to produce a signed x402 v2 `PAYMENT-SIGNATURE` payload */
        payHandler?: HolosolPaymentPayHandler;
        /** Optional funded session token reused via `Authorization: Bearer <token>` */
        sessionToken?: string;
        /** Target Holosol RPC URL (defaults to `https://holosol.xyz/rpc`) */
        url?: string;
    }>;

function bytesToBase64(bytes: Uint8Array): string {
    if (typeof globalThis.btoa === 'function') {
        let binary = '';
        for (let i = 0; i < bytes.length; i += 1) {
            binary += String.fromCharCode(bytes[i]);
        }
        return globalThis.btoa(binary);
    }
    return Buffer.from(bytes).toString('base64');
}

function base64ToBytes(encoded: string): Uint8Array {
    const normalized = encoded.trim().replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
    if (typeof globalThis.atob === 'function') {
        const binary = globalThis.atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) {
            bytes[i] = binary.charCodeAt(i);
        }
        return bytes;
    }
    return new Uint8Array(Buffer.from(padded, 'base64'));
}

export function encodeHolosolBase64Json(value: unknown): string {
    return bytesToBase64(new TextEncoder().encode(JSON.stringify(value)));
}

export function decodeHolosolBase64Json<T>(encoded: string): T {
    return JSON.parse(new TextDecoder().decode(base64ToBytes(encoded))) as T;
}

function getFacilitatorUrl(req: HolosolPaymentRequirements): string {
    const facilitator = req.extra?.facilitator;
    return typeof facilitator === 'string' ? facilitator.toLowerCase() : '';
}

function hasGaslessFeePayer(req: HolosolPaymentRequirements): boolean {
    const feePayer = req.extra?.feePayer;
    return typeof feePayer === 'string' && feePayer.length > 0;
}

function scoreRequirement(
    req: HolosolPaymentRequirements,
    preferredFacilitators: readonly string[],
    preferGasless: boolean,
): number {
    let score = 0;
    if (preferGasless && hasGaslessFeePayer(req)) {
        score += 1000;
    }
    const facilitator = getFacilitatorUrl(req);
    if (facilitator) {
        const idx = preferredFacilitators.findIndex(f => facilitator.includes(f.toLowerCase()));
        if (idx !== -1) {
            score += 500 - idx * 50;
        }
    }
    if (req.scheme === 'exact') {
        score += 25;
    }
    return score;
}

/**
 * Selects the highest-priority payment requirement from a Holosol x402 v2
 * `PAYMENT-REQUIRED` challenge, preferring 0 SOL gas PayAI / Kobaru / Ultravioleta rails.
 */
export function selectHolosolPaymentRequirement(
    required: HolosolPaymentRequired,
    options: HolosolRequirementSelectorOptions = {},
): HolosolPaymentRequirements {
    const {
        maxAmount,
        preferGasless = true,
        preferredFacilitators = HOLOSOL_PREFERRED_FACILITATORS,
        preferredNetworks,
        preferredSchemes,
    } = options;

    let candidates = [...required.accepts];
    if (candidates.length === 0) {
        throw new Error('Holosol x402 PAYMENT-REQUIRED contains no accepts entries');
    }

    if (preferredNetworks && preferredNetworks.length > 0) {
        const matches = candidates.filter(req => preferredNetworks.includes(req.network));
        if (matches.length > 0) {
            candidates = matches;
        }
    }

    if (preferredSchemes && preferredSchemes.length > 0) {
        const matches = candidates.filter(req => preferredSchemes.includes(req.scheme));
        if (matches.length > 0) {
            candidates = matches;
        }
    }

    candidates.sort(
        (a, b) =>
            scoreRequirement(b, preferredFacilitators, preferGasless) -
            scoreRequirement(a, preferredFacilitators, preferGasless),
    );

    const selected = candidates[0];
    if (maxAmount !== undefined) {
        const maxAtomic = BigInt(maxAmount);
        const reqAtomic = BigInt(selected.amount);
        if (reqAtomic > maxAtomic) {
            throw new Error(
                `Holosol x402 payment amount ${reqAtomic.toString()} exceeds configured maxAmount ${maxAtomic.toString()}`,
            );
        }
    }

    return selected;
}

function resolveTargetUrl(baseUrl: string, appId?: string): string {
    if (!appId) {
        return baseUrl;
    }
    try {
        const parsed = new URL(baseUrl);
        if (!parsed.searchParams.has('app')) {
            parsed.searchParams.set('app', appId);
        }
        return parsed.toString();
    } catch {
        return baseUrl;
    }
}

/**
 * Creates a drop-in `@solana/kit` {@link RpcTransport} backed by Holosol x402 v2 SuperRPC
 * (`https://holosol.xyz/rpc` by default), with automatic HTTP `402 PAYMENT-REQUIRED` negotiation,
 * 0 SOL gas facilitator selection, and `PAYMENT-RESPONSE` `sessionToken` reuse.
 *
 * @example
 * ```ts
 * import { createHolosolRpcTransport, createSolanaRpcFromTransport } from '@solana/kit';
 *
 * const rpc = createSolanaRpcFromTransport(createHolosolRpcTransport({ payHandler }));
 * const slot = await rpc.getSlot().send();
 * ```
 */
export function createHolosolRpcTransport(config: HolosolRpcTransportConfig = {}): RpcTransport {
    const {
        appId,
        fetch: customFetch,
        fromJson,
        headers,
        maxAmount,
        onPaymentRequired,
        onPaymentResponse,
        payHandler,
        preferGasless,
        preferredFacilitators,
        preferredNetworks,
        preferredSchemes,
        toJson,
        url = HOLOSOL_MAINNET_RPC,
    } = config;

    if (__DEV__ && headers) {
        assertIsAllowedHttpRequestHeaders(headers);
    }

    let dispatcherConfig: { dispatcher: Dispatcher | undefined } | undefined;
    if (__NODEJS__ && 'dispatcher_NODE_ONLY' in config) {
        dispatcherConfig = { dispatcher: config.dispatcher_NODE_ONLY };
    }

    const customHeaders = headers ? normalizeHeaders(headers) : undefined;
    const targetUrl = resolveTargetUrl(url, appId);
    const hasStaticAuth = Boolean(customHeaders && ('authorization' in customHeaders || 'x-api-key' in customHeaders));
    let sessionToken = config.sessionToken;

    return async function makeHolosolHttpRequest<TResponse>({
        payload,
        signal,
    }: Parameters<RpcTransport>[0]): Promise<RpcResponse<TResponse>> {
        const fetchImpl = customFetch ?? globalThis.fetch;
        const body = toJson
            ? toJson(payload)
            : isSolanaRequest(payload)
              ? stringifyJsonWithBigInts(payload)
              : JSON.stringify(payload);

        const buildRequestInit = (
            extraHeaders?: Readonly<Record<string, string>>,
            useCachedSession = true,
        ): RequestInit & { dispatcher?: Dispatcher } => ({
            ...dispatcherConfig,
            body,
            headers: {
                ...customHeaders,
                ...(useCachedSession && sessionToken && !hasStaticAuth
                    ? { authorization: `Bearer ${sessionToken}` }
                    : undefined),
                ...extraHeaders,
                accept: 'application/json',
                'content-type': 'application/json; charset=utf-8',
            },
            method: 'POST',
            signal,
        });

        let response = await fetchImpl(targetUrl, buildRequestInit());

        if (response.status === 402 && payHandler) {
            const paymentRequiredHeader = response.headers.get(HOLOSOL_PAYMENT_REQUIRED_HEADER);
            if (paymentRequiredHeader) {
                const required = decodeHolosolBase64Json<HolosolPaymentRequired>(paymentRequiredHeader);
                const selectedRequirement = selectHolosolPaymentRequirement(required, {
                    maxAmount,
                    preferGasless,
                    preferredFacilitators,
                    preferredNetworks,
                    preferredSchemes,
                });
                onPaymentRequired?.(required, selectedRequirement);
                const paymentPayload = await payHandler(required, selectedRequirement);
                const encodedSignature = encodeHolosolBase64Json(paymentPayload);

                // Clear any stale cached session token before retrying with a fresh signature.
                sessionToken = undefined;
                response = await fetchImpl(
                    targetUrl,
                    buildRequestInit({ [HOLOSOL_PAYMENT_SIGNATURE_HEADER]: encodedSignature }, false),
                );
            }
        }

        const sessionHeader = response.headers.get('x-holosol-session');
        if (sessionHeader && sessionHeader.trim().length > 0) {
            sessionToken = sessionHeader.trim();
        }

        const paymentResponseHeader = response.headers.get(HOLOSOL_PAYMENT_RESPONSE_HEADER);
        if (paymentResponseHeader) {
            const decoded = decodeHolosolBase64Json<HolosolPaymentResponse>(paymentResponseHeader);
            if (typeof decoded.sessionToken === 'string' && decoded.sessionToken.length > 0) {
                sessionToken = decoded.sessionToken;
            }
            if (onPaymentResponse) {
                const execUs = Number(response.headers.get('x-holosol-exec-us') ?? '0');
                const actualCredits = Number(
                    response.headers.get('x-holosol-credits-charged') ??
                        response.headers.get('x-holosol-actual-credits') ??
                        '0',
                );
                const remainingRaw = response.headers.get('x-holosol-credits-remaining');
                const creditsRemaining = remainingRaw !== null ? Number(remainingRaw) : decoded.creditsRemaining;
                onPaymentResponse(decoded, {
                    actualCredits,
                    creditsRemaining,
                    execUs,
                });
            }
        }

        if (!response.ok) {
            throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
                headers: response.headers,
                message: response.statusText,
                statusCode: response.status,
            });
        }

        const rawResponse = await response.text();
        if (fromJson) {
            return fromJson(rawResponse, payload) as TResponse;
        }
        return (isSolanaRequest(payload) ? parseJsonWithBigInts(rawResponse) : JSON.parse(rawResponse)) as TResponse;
    };
}

import { SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, SolanaError } from '@solana/errors';

import {
    createHolosolRpcTransport,
    decodeHolosolBase64Json,
    encodeHolosolBase64Json,
    HOLOSOL_MAINNET_RPC,
    HOLOSOL_PAYMENT_REQUIRED_HEADER,
    HOLOSOL_PAYMENT_RESPONSE_HEADER,
    HOLOSOL_PAYMENT_SIGNATURE_HEADER,
    HOLOSOL_X402_VERSION,
    type HolosolPaymentPayload,
    type HolosolPaymentRequired,
    selectHolosolPaymentRequirement,
} from '../holosol-x402-transport';

function makeSamplePaymentRequired(): HolosolPaymentRequired {
    return {
        accepts: [
            {
                amount: '700',
                asset: 'So11111111111111111111111111111111111111112',
                extra: {
                    decimals: 9,
                    facilitator: 'holosol-native',
                    symbol: 'SOL',
                },
                maxTimeoutSeconds: 60,
                network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
                payTo: 'EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv',
                scheme: 'exact',
            },
            {
                amount: '100',
                asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
                extra: {
                    decimals: 6,
                    facilitator: 'https://facilitator.ultravioletadao.xyz',
                    feePayer: 'F742C4VfFLQ9zRQyithoj5229ZgtX2WqKCSFKgH2EThq',
                    symbol: 'USDC',
                },
                maxTimeoutSeconds: 60,
                network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
                payTo: 'EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv',
                scheme: 'exact',
            },
            {
                amount: '100',
                asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
                extra: {
                    decimals: 6,
                    facilitator: 'https://facilitator.payai.network',
                    feePayer: 'CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww',
                    symbol: 'USDC',
                },
                maxTimeoutSeconds: 60,
                network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
                payTo: 'EimgziyPcdpPeQArPdAf1FBLh8G4Mtw8payWdEaXn7cv',
                scheme: 'exact',
            },
        ],
        error: 'PAYMENT-SIGNATURE header or funded session token required',
        resource: {
            description: 'Solana JSON-RPC (getSlot)',
            mimeType: 'application/json',
            serviceName: 'Holosol x402 SuperRPC',
            url: HOLOSOL_MAINNET_RPC,
        },
        x402Version: HOLOSOL_X402_VERSION,
    };
}

function mockResponse(body: string, init: { headers?: Record<string, string>; status: number; statusText?: string }) {
    const headers = new Headers(init.headers);
    return {
        headers,
        json: () => Promise.resolve(JSON.parse(body)),
        ok: init.status >= 200 && init.status < 300,
        status: init.status,
        statusText: init.statusText ?? (init.status === 200 ? 'OK' : 'Error'),
        text: () => Promise.resolve(body),
    } as unknown as Response;
}

describe('createHolosolRpcTransport', () => {
    it('prefers 0 SOL gas PayAI facilitator and enforces maxAmount', () => {
        const required = makeSamplePaymentRequired();
        const selected = selectHolosolPaymentRequirement(required);
        expect(selected.extra?.facilitator).toBe('https://facilitator.payai.network');
        expect(selected.extra?.feePayer).toBe('CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww');
        expect(() => selectHolosolPaymentRequirement(required, { maxAmount: 50 })).toThrow(
            /exceeds configured maxAmount/i,
        );
    });

    it('handles HTTP 402 -> sign -> retry -> 200 with Solana BigInt parsing and session reuse', async () => {
        const required = makeSamplePaymentRequired();
        const recordedCalls: Array<{ headers: Headers; url: string }> = [];
        const onPaymentResponse = jest.fn();

        const fetchMock = jest.fn((input: RequestInfo | URL, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input.toString();
            const headers = new Headers(init?.headers);
            recordedCalls.push({ headers, url });

            if (headers.get('authorization') === 'Bearer kit_sess_123') {
                return Promise.resolve(
                    mockResponse('{"jsonrpc":"2.0","id":2,"result":480910001}', {
                        headers: {
                            'content-type': 'application/json',
                            [HOLOSOL_PAYMENT_RESPONSE_HEADER]: encodeHolosolBase64Json({
                                creditsCharged: 2,
                                creditsRemaining: 98,
                                sessionToken: 'kit_sess_123',
                                success: true,
                                transaction: 'session-debit',
                            }),
                            'x-holosol-actual-credits': '2',
                            'x-holosol-credits-remaining': '98',
                            'x-holosol-exec-us': '310',
                        },
                        status: 200,
                    }),
                );
            }

            const sigHdr = headers.get(HOLOSOL_PAYMENT_SIGNATURE_HEADER);
            if (!sigHdr) {
                return Promise.resolve(
                    mockResponse('{"error":"Payment Required"}', {
                        headers: {
                            'content-type': 'application/json',
                            [HOLOSOL_PAYMENT_REQUIRED_HEADER]: encodeHolosolBase64Json(required),
                        },
                        status: 402,
                        statusText: 'Payment Required',
                    }),
                );
            }

            const decoded = decodeHolosolBase64Json<HolosolPaymentPayload>(sigHdr);
            expect(decoded.x402Version).toBe(2);
            expect(decoded.accepted.extra?.facilitator).toBe('https://facilitator.payai.network');

            return Promise.resolve(
                mockResponse('{"jsonrpc":"2.0","id":1,"result":480910000}', {
                    headers: {
                        'content-type': 'application/json',
                        [HOLOSOL_PAYMENT_RESPONSE_HEADER]: encodeHolosolBase64Json({
                            creditsCharged: 2,
                            creditsRemaining: 100,
                            sessionToken: 'kit_sess_123',
                            success: true,
                            transaction: '5xKitTxMock',
                        }),
                        'x-holosol-actual-credits': '2',
                        'x-holosol-credits-remaining': '100',
                        'x-holosol-exec-us': '450',
                    },
                    status: 200,
                }),
            );
        }) as unknown as typeof globalThis.fetch;

        const payHandler = jest.fn((req, selected) =>
            Promise.resolve({
                accepted: selected,
                payload: { transaction: 'signed_kit_tx_b64' },
                resource: req.resource,
                x402Version: HOLOSOL_X402_VERSION,
            }),
        );

        const transport = createHolosolRpcTransport({
            appId: 'kit-demo',
            fetch: fetchMock,
            onPaymentResponse,
            payHandler,
        });

        const first = await transport<{ result: bigint }>({
            payload: { id: 1, jsonrpc: '2.0', method: 'getSlot', params: [] },
        });
        expect(first).toEqual({ id: 1n, jsonrpc: '2.0', result: 480910000n });
        expect(payHandler).toHaveBeenCalledTimes(1);
        expect(recordedCalls[0].url).toBe('https://holosol.xyz/rpc?app=kit-demo');

        const second = await transport<{ result: bigint }>({
            payload: { id: 2, jsonrpc: '2.0', method: 'getSlot', params: [] },
        });
        expect(second).toEqual({ id: 2n, jsonrpc: '2.0', result: 480910001n });
        expect(payHandler).toHaveBeenCalledTimes(1);
        expect(recordedCalls).toHaveLength(3);
        expect(recordedCalls[2].headers.get('authorization')).toBe('Bearer kit_sess_123');
        expect(onPaymentResponse).toHaveBeenCalledTimes(2);
    });

    it('re-negotiates when an initial sessionToken expires with HTTP 402', async () => {
        const required = makeSamplePaymentRequired();
        let authOnRetry: string | null = 'unset';

        const fetchMock = jest.fn((_input: RequestInfo | URL, init?: RequestInit) => {
            const headers = new Headers(init?.headers);
            if (headers.get('authorization') === 'Bearer stale_token') {
                return Promise.resolve(
                    mockResponse('{"error":"Session expired"}', {
                        headers: {
                            [HOLOSOL_PAYMENT_REQUIRED_HEADER]: encodeHolosolBase64Json(required),
                        },
                        status: 402,
                        statusText: 'Payment Required',
                    }),
                );
            }
            if (headers.has(HOLOSOL_PAYMENT_SIGNATURE_HEADER)) {
                authOnRetry = headers.get('authorization');
                return Promise.resolve(
                    mockResponse('{"jsonrpc":"2.0","id":1,"result":480910555}', {
                        headers: {
                            [HOLOSOL_PAYMENT_RESPONSE_HEADER]: encodeHolosolBase64Json({
                                sessionToken: 'fresh_kit_token',
                                success: true,
                            }),
                        },
                        status: 200,
                    }),
                );
            }
            if (headers.get('authorization') === 'Bearer fresh_kit_token') {
                return Promise.resolve(mockResponse('{"jsonrpc":"2.0","id":2,"result":480910556}', { status: 200 }));
            }
            return Promise.resolve(mockResponse('unexpected', { status: 500, statusText: 'Unexpected' }));
        }) as unknown as typeof globalThis.fetch;

        const payHandler = jest.fn((req, selected) => ({
            accepted: selected,
            payload: { transaction: 'reauth_kit_tx' },
            resource: req.resource,
            x402Version: HOLOSOL_X402_VERSION,
        }));

        const transport = createHolosolRpcTransport({
            fetch: fetchMock,
            payHandler,
            sessionToken: 'stale_token',
        });

        const r1 = await transport({ payload: { id: 1, jsonrpc: '2.0', method: 'getSlot' } });
        expect(r1).toEqual({ id: 1n, jsonrpc: '2.0', result: 480910555n });
        expect(authOnRetry).toBeNull();
        expect(payHandler).toHaveBeenCalledTimes(1);

        const r2 = await transport({ payload: { id: 2, jsonrpc: '2.0', method: 'getSlot' } });
        expect(r2).toEqual({ id: 2n, jsonrpc: '2.0', result: 480910556n });
        expect(payHandler).toHaveBeenCalledTimes(1);
    });

    it('throws SolanaError on non-200 HTTP errors when payHandler is omitted or status is not 402', async () => {
        const expectedHeaders = new Headers({ 'content-type': 'application/json' });
        const fetchMock = jest.fn(() =>
            Promise.resolve({
                headers: expectedHeaders,
                ok: false,
                status: 402,
                statusText: 'Payment Required',
                text: () => Promise.resolve('{"error":"Payment Required"}'),
            } as unknown as Response),
        ) as unknown as typeof globalThis.fetch;

        const transport = createHolosolRpcTransport({ fetch: fetchMock });

        await expect(transport({ payload: { id: 1, jsonrpc: '2.0', method: 'getSlot' } })).rejects.toThrow(
            new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
                headers: expectedHeaders,
                message: 'Payment Required',
                statusCode: 402,
            }),
        );
    });
});

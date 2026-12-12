import type { ContentInfo, SearchParams, SearchResponse, SegmentResponse, StreamingSessionResult } from '../types';
import { type CardsResponse } from '../core/Card';
/**
 * A JubJub backend call that did not succeed: a non-2xx status, or a 2xx body
 * missing what the SDK needs. Distinct from wallet errors on purpose: the
 * gate says "Payment service unavailable" for THIS and for nothing else.
 */
export declare class ApiHttpError extends Error {
    readonly name = "ApiHttpError";
    readonly status: number;
    readonly body: string;
    readonly call: string;
    constructor(call: string, status: number, body?: string);
}
export declare function isApiHttpError(err: unknown): err is ApiHttpError;
export declare class ApiClient {
    private apiUrl;
    private sessionToken;
    constructor(apiUrl: string);
    setSessionToken(token: string): void;
    /** Drop the held token (expired or revoked) so the next open signs afresh. */
    clearSessionToken(): void;
    /** 2.6.0: whether the last getPlaybackInfo call carried a viewer token. */
    lastPlaybackInfoSignedIn: boolean;
    /** True once a viewer/session token is held — the signature step can be skipped. */
    hasSessionToken(): boolean;
    registerContent(platformKey: string, info: {
        creator: string;
        title: string;
        mediaUrl: string;
        description?: string;
        pricePerMinute?: number;
        platformName?: string;
        platformVideoId?: string;
        platformVideoUrl?: string;
    }): Promise<{
        content_id: string;
        [key: string]: unknown;
    }>;
    /**
     * 2.6.0: sends the viewer token when one is held, so the playback grant
     * that comes back is issued to this viewer. Without a token the call is
     * exactly as before (no headers).
     */
    getPlaybackInfo(contentId: string): Promise<ContentInfo>;
    /**
     * Mint a viewer session token, proving control of `walletAddress` first.
     *
     * K1-1(d): without proof, anyone can mint a token for someone else's wallet
     * and stream against their standing USDC allowance. The proof reuses the
     * backend's deployed SIWE flow — GET /v2/auth/wallet-nonce issues a
     * single-use nonce + canonical message, the viewer signs it, and
     * viewer-session verifies before minting.
     *
     * @param signMessage Signer from the connected wallet. REQUIRED: there is
     *   deliberately no unproven fallback — the server rejects that path once
     *   VIEWER_SESSION_REQUIRE_PROOF is on, and a silent fallback would keep
     *   the hole open indefinitely.
     * @param opts.proof A sign-in the wallet already made in the connect
     *   prompt (wallet_connect + signInWithEthereum, 2.5.0): posted as is, no
     *   second prompt. Absent: the server-built message is signed, as before.
     * @param opts.devicePublicKey The public half of this site's device key:
     *   the backend then remembers the sign-in on this site for 30 days and
     *   answers remembered_session_id (see rememberedSignIn.ts).
     */
    createViewerSession(contentId: string, walletAddress: string, signMessage: (message: string) => Promise<string>, opts?: {
        proof?: {
            message: string;
            signature: string;
            nonce: string;
        } | null;
        devicePublicKey?: {
            kty: string;
            crv: string;
            x: string;
            y: string;
        } | null;
    }): Promise<{
        sessionToken: string;
        profileId: string;
        remembered_session_id?: string | null;
        remembered_until?: string | null;
    }>;
    private _postViewerSession;
    /**
     * Search JubJub's discoverable catalogue. Free — search is the discovery
     * funnel; only per-piece unlocks are priced.
     *
     * Auth is the platform key. The backend FORCES the projected public
     * corpus for platform-key principals regardless of any scope value, so
     * this can only ever see what creators have left discoverable, with
     * owner identifiers stripped server-side. Pass a response's next_cursor
     * back as `cursor` to continue; null means the corpus is exhausted.
     */
    search(platformKey: string, params?: SearchParams): Promise<SearchResponse>;
    private authHeaders;
    /**
     * @param playbackGrant Opaque `jjg_` grant from getPlaybackInfo. Omitted
     *   when absent (older backend) — the server is in accept-not-require
     *   mode, so a missing grant must not fail the call.
     */
    createStreamingSession(contentId: string, walletAddress: string, playbackGrant?: string | null, 
    /**
     * 2.4.0: open a card session against this card. Omitted (null or
     * undefined) the body is exactly what it was before cards.
     */
    cardTokenId?: number | null): Promise<StreamingSessionResult>;
    /**
     * 2.4.0: the cards `holder` holds, read live by the backend
     * (GET /v2/public/cards?holder=). The platform key names the site, so the
     * mint link carries that site's referral.
     */
    getCards(holder: string, platformKey?: string | null): Promise<CardsResponse>;
    /**
     * Tier 2 only: after payment is secured, resolve a short-lived,
     * session-scoped signed playback URL. Authenticated with the streaming
     * session token (jj_ Bearer) — the backend gates issuance on the live paid
     * session. Returns the signed URL to set as the <video> source plus the TTL
     * the backend stamped on it, so the SDK can re-resolve a fresh URL BEFORE
     * this one expires (the short-TTL re-resolve loop in PlaybackUrlRefresher).
     *
     * Throws (incl. 403/404) whenever the session is no longer active — callers
     * MUST treat that as fail-closed and never fall back to a durable URL.
     */
    getSessionPlaybackUrl(sessionId: string): Promise<{
        url: string;
        expiresInSeconds: number;
    }>;
    /**
     * Record one six-second segment against a session and return what the
     * backend said about it (SegmentResponse). Before 2.2.0 the body was not
     * read; now `status` and `end_reason` decide whether metering continues
     * (sessionLifecycle.segmentOutcome): a session that reached its $2.00 cap
     * answers 200 with status "closed" and end_reason "cap_reached", and the
     * SDK rolls over to a new one. Returns null when the call failed or the
     * body could not be read; the caller keeps metering and the next segment
     * settles it.
     */
    recordSegment(sessionId: string): Promise<SegmentResponse | null>;
    closeSession(sessionId: string, playbackSeconds: number): Promise<void>;
    beaconClose(sessionId: string, walletAddress: string, playbackSeconds: number): void;
}
/**
 * A segment body as the SDK reads it. Missing fields take their neutral
 * value: no status reads as "active" (an older backend accepted the segment
 * with 200 and said nothing more), no end_reason is null. Never throws.
 */
export declare function toSegmentResponse(sessionId: string, raw: unknown): SegmentResponse;
/**
 * Playback info as the SDK exposes it (content:loaded, getContentInfo()).
 * An explicit whitelist, not the raw body: whatever else the backend returns
 * -- including, on an older backend, the creator's profile_id or email --
 * never reaches the host page. The creator is carried only as a public
 * profile (display name, avatar, handle, member_ref).
 */
export declare function toContentInfo(raw: any): ContentInfo;
